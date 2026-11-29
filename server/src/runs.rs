//! Exécutions : copie de travail, étapes (préparation, collections, playbook), journal et évènements en direct.
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::Instant;

use rusqlite::params;
use serde_json::{Map, Value, json};

use crate::{Bad, Get, R, data, epoch, hosts, int, log, lossy, now, one, q, sources, st, x};

re!(RECAP, r"(?m)^(\S+)\s+:\s+ok=\d+\s+changed=\d+\s+unreachable=(\d+)\s+failed=(\d+)");
re!(TAG, r"^[\w.-]+$");
static PROCS: LazyLock<Mutex<HashMap<i64, u32>>> = LazyLock::new(Default::default);
static CANCELLED: LazyLock<Mutex<HashSet<i64>>> = LazyLock::new(Default::default);

fn cancelled(rid: i64) -> bool {
    CANCELLED.lock().unwrap().contains(&rid)
}

fn kill(pid: u32, sig: i32) {
    unsafe { libc::kill(-(pid as i32), sig) }; // tout le groupe : ansible et ses connexions ssh
}

pub fn recap(log: &str) -> HashMap<String, &'static str> {
    RECAP
        .captures_iter(log)
        .map(|m| (m[1].to_string(), if &m[2] != "0" { "unreachable" } else if &m[3] != "0" { "failed" } else { "ok" }))
        .collect()
}

pub fn start_run(b: &Value) -> R {
    let (p, root) = sources::project_row(int(b.get("project_id"), 0)?)?;
    let pb = st(b.get("playbook"));
    let playbooks: Vec<Value> = serde_json::from_str(p.s("playbooks"))?;
    need!(playbooks.iter().any(|x| x["file"] == pb.as_str()), "Choisis un playbook du projet");
    let ids = b.get("host_ids").and_then(Value::as_array).into_iter().flatten().map(|v| int(Some(v), 0)).collect::<R<HashSet<i64>>>()?;
    let hosts = q("select * from hosts order by name", params![])?;
    let chosen: Vec<&str> = hosts.iter().filter(|h| ids.contains(&h.i("id"))).map(|h| h.s("name")).collect();
    need!(!chosen.is_empty() && chosen.len() == ids.len(), "Choisis au moins un hôte");
    let mut tags: Vec<String> = vec![];
    for t in b.get("tags").and_then(Value::as_array).into_iter().flatten() {
        let t = st(Some(t)).trim().to_string();
        if !t.is_empty() && !tags.contains(&t) {
            tags.push(t);
        }
    }
    need!(tags.iter().all(|t| TAG.is_match(t)), "Tag invalide");
    let verbosity = int(b.get("verbosity"), 0)?;
    need!((0..=4).contains(&verbosity), "Verbosité invalide");
    let local_vars = st(b.get("vars"));
    // Mots de passe du premier lancement (--ask-pass / --ask-become-pass) : jamais en base.
    let secrets: Map<String, Value> = [("ansible_password", "ssh_password"), ("ansible_become_password", "become_password")]
        .into_iter()
        .filter_map(|(k, f)| Some((k.to_string(), json!(Some(st(b.get(f))).filter(|v| !v.is_empty())?))))
        .collect();
    let flag = |k: &str| b.get(k).and_then(Value::as_bool).unwrap_or(false);
    let (check, diff, galaxy) = (flag("check"), flag("diff"), flag("galaxy"));
    let opts = json!({"tags": tags, "check": check, "diff": diff, "galaxy": galaxy, "verbosity": verbosity, "passwords": !secrets.is_empty()});

    x("update projects set vars = ? where id = ?", params![local_vars, p.i("id")])?;
    let project = if p.s("path").is_empty() { p.s("source_name") } else { p.s("path") };
    let rid = x(
        "insert into runs (project_id, project, source, playbook, commit_sha, options, vars, status, started_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![p.i("id"), project, p.s("source_name"), pb, p.get("commit_sha").and_then(Value::as_str), opts.to_string(), local_vars, "running", now()],
    )?;
    for h in hosts.iter().filter(|h| ids.contains(&h.i("id"))) {
        x("insert into run_hosts (run_id, host_id, name, status) values (?, ?, ?, ?)", params![rid, h.i("id"), h.s("name"), "running"])?;
    }

    let d = data().join("runs").join(rid.to_string());
    fs::create_dir_all(&d)?;
    // Inventaire complet (groupes, hostvars des autres hôtes) + --limit sur la sélection.
    let inv = hosts::write_inventory(&d, &hosts)?;
    let mut cmd: Vec<String> = vec!["ansible-playbook".into(), "-i".into(), inv.to_string_lossy().into(), "--limit".into(), chosen.join(",")];
    if !secrets.is_empty() {
        let path = d.join("secrets.json");
        OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?.write_all(Value::Object(secrets).to_string().as_bytes())?;
        cmd.extend(["-e".into(), format!("@{}", path.display())]);
    }
    if !tags.is_empty() {
        cmd.extend(["--tags".into(), tags.join(",")]);
    }
    cmd.extend(check.then(|| "--check".into()).into_iter().chain(diff.then(|| "--diff".into())));
    if verbosity > 0 {
        cmd.push(format!("-{}", "v".repeat(verbosity as usize)));
    }
    let work = d.join("src").join(p.s("path"));
    cmd.push(work.join(&pb).to_string_lossy().into());
    let mut steps = vec![];
    if galaxy {
        steps.push(("galaxy", ["ansible-galaxy", "install", "-r", "requirements.yml"].map(String::from).to_vec()));
    }
    steps.push(("playbook", cmd));
    log("info", format!("Exécution #{rid} lancée : {project}/{pb} sur {} · options {opts}", chosen.join(", ")));
    thread::spawn(move || execute(rid, root, work, local_vars, steps));
    Ok(json!({"id": rid}))
}

/// Fichiers et dossiers jamais copiés : historique git, valeurs locales de la source, inventaire de la source.
fn ignored(name: &str) -> bool {
    matches!(name, ".git" | "inventory.ini" | ".DS_Store") || name.ends_with("-local.yml") || name.ends_with(".local.yml")
}

fn copy_tree(src: &Path, dst: &Path) -> R<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)?.flatten() {
        let name = e.file_name();
        if ignored(&name.to_string_lossy()) {
            continue;
        }
        let (from, to, t) = (e.path(), dst.join(&name), e.file_type()?);
        if t.is_symlink() {
            std::os::unix::fs::symlink(fs::read_link(&from)?, &to)?;
        } else if t.is_dir() {
            copy_tree(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Étapes OpenOps (préparation, collections, playbook) dans le même fichier que les évènements du plugin.
struct Events(Option<File>);

impl Events {
    fn phase(&mut self, id: &str, state: &str) {
        if let Some(f) = &mut self.0 {
            let _ = f.write_all(format!("{}\n", json!({"t": epoch(), "e": "phase", "id": id, "state": state})).as_bytes());
        }
    }
}

fn prepare(log: &mut File, src: &Path, d: &Path, work: &Path, local_vars: &str) -> R<()> {
    writeln!(log, "# Copie de travail de {}", src.display())?;
    copy_tree(src, &d.join("src"))?;
    if !local_vars.trim().is_empty() {
        fs::create_dir_all(work.join("group_vars/all"))?;
        fs::write(work.join("group_vars/all/90-local.yml"), local_vars)?;
        writeln!(log, "# Variables locales écrites dans group_vars/all/90-local.yml")?;
    }
    // Plugin d'étapes : chargé d'office depuis callback_plugins/ à côté du playbook, ansible.cfg intact
    fs::create_dir_all(work.join("callback_plugins"))?;
    fs::write(work.join("callback_plugins/openops_events.py"), hosts::PLUGIN)?;
    Ok(())
}

fn run_step(rid: i64, log: &mut File, work: &Path, events: &Path, cmd: &[String]) -> i32 {
    let _ = write!(log, "\n$ {}\n\n", shlex::try_join(cmd.iter().map(String::as_str)).unwrap_or_default());
    let spawn = (|| -> R<std::process::Child> {
        Ok(Command::new(&cmd[0])
            .args(&cmd[1..])
            .current_dir(work)
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log.try_clone()?)
            .envs(hosts::run_env()?)
            .env("OPENOPS_EVENTS", events)
            .process_group(0)
            .spawn()?)
    })();
    let mut child = match spawn {
        Ok(c) => c,
        Err(e) => {
            let _ = writeln!(log, "\nErreur OpenOps : impossible de lancer {} : {}", cmd[0], e.0);
            return -1;
        }
    };
    PROCS.lock().unwrap().insert(rid, child.id());
    if cancelled(rid) {
        kill(child.id(), libc::SIGTERM); // annulé entre le lancement et l'enregistrement du processus
    }
    let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
    PROCS.lock().unwrap().remove(&rid);
    code
}

/// Copie la source (jamais modifiée), y écrit les variables locales, lance les étapes, nettoie.
fn execute(rid: i64, src: PathBuf, work: PathBuf, local_vars: String, steps: Vec<(&'static str, Vec<String>)>) {
    let d = data().join("runs").join(rid.to_string());
    let started = Instant::now();
    let mut ev = Events(OpenOptions::new().create(true).append(true).open(d.join("events.jsonl")).ok());
    let mut code = -1;
    if let Ok(mut log) = File::create(d.join("log.txt")) {
        ev.phase("prepare", "running");
        match prepare(&mut log, &src, &d, &work, &local_vars) {
            Err(e) => {
                let _ = writeln!(log, "\nErreur OpenOps : {}", e.0); // copie ratée : visible dans le journal plutôt que perdue
                ev.phase("prepare", "failed");
            }
            Ok(()) => {
                ev.phase("prepare", "ok");
                for (phase, cmd) in &steps {
                    if cancelled(rid) {
                        break;
                    }
                    let t0 = Instant::now();
                    ev.phase(phase, "running");
                    code = run_step(rid, &mut log, &work, &d.join("events.jsonl"), cmd);
                    let _ = writeln!(log, "\n# Étape {phase} terminée : code {code}, {:.1} s", t0.elapsed().as_secs_f64());
                    ev.phase(phase, if cancelled(rid) { "cancelled" } else if code == 0 { "ok" } else { "failed" });
                    if code != 0 {
                        break;
                    }
                }
            }
        }
    }
    let _ = fs::remove_file(d.join("secrets.json"));
    let _ = fs::remove_dir_all(d.join("src"));
    let was_cancelled = CANCELLED.lock().unwrap().remove(&rid);
    let per_host = recap(&lossy(&fs::read(d.join("log.txt")).unwrap_or_default()));
    let status = if was_cancelled { "cancelled" } else if code == 0 { "ok" } else { "failed" };
    let fallback = if code == 0 && !was_cancelled { "skipped" } else { status };
    for t in q("select name from run_hosts where run_id = ?", params![rid]).unwrap_or_default() {
        let s = per_host.get(t.s("name")).copied().unwrap_or(fallback);
        let _ = x("update run_hosts set status = ? where run_id = ? and name = ?", params![s, rid, t.s("name")]);
    }
    let _ = x("update runs set status = ?, ended_at = ? where id = ?", params![status, now(), rid]);
    let hosts: Vec<String> = per_host.iter().map(|(h, s)| format!("{h} {s}")).collect();
    log(
        if status == "ok" { "info" } else { "warn" },
        format!("Exécution #{rid} terminée : {status} en {:.0} s{}", started.elapsed().as_secs_f64(), if hosts.is_empty() { String::new() } else { format!(" ({})", hosts.join(", ")) }),
    );
}

pub fn cancel_run(rid: i64) -> R {
    let run = one("select status from runs where id = ?", params![rid])?;
    need!(run.is_some_and(|r| r.s("status") == "running"), "Cette exécution n’est pas en cours");
    CANCELLED.lock().unwrap().insert(rid);
    if let Some(&pid) = PROCS.lock().unwrap().get(&rid) {
        kill(pid, libc::SIGTERM);
    }
    log("warn", format!("Exécution #{rid} : annulation demandée"));
    Ok(json!({"ok": true}))
}

pub fn run_detail(rid: i64) -> R {
    let mut r = one("select * from runs where id = ?", params![rid])?.ok_or_else(|| Bad("Exécution introuvable".into()))?;
    let options: Value = serde_json::from_str(r.s("options"))?;
    r.insert("options".into(), options);
    r.insert("targets".into(), json!(q("select * from run_hosts where run_id = ? order by name", params![rid])?));
    Ok(Value::Object(r))
}

/// Suite d'un fichier à partir d'`offset`, en lignes entières si demandé (jamais un caractère UTF-8 coupé).
fn tail(path: &Path, offset: i64, whole_lines: bool) -> R<(String, i64)> {
    let mut buf = vec![];
    if let Ok(mut f) = File::open(path) {
        f.seek(SeekFrom::Start(offset as u64))?;
        f.read_to_end(&mut buf)?;
    }
    if whole_lines {
        buf.truncate(buf.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1));
    }
    Ok((lossy(&buf), offset + buf.len() as i64))
}

/// Journal brut + évènements d'étapes depuis les positions déjà lues par le navigateur.
pub fn run_live(rid: i64, log_offset: i64, events_offset: i64) -> R {
    // statut lu avant les fichiers : si l'exécution est finie, ils sont complets
    let run = one("select status from runs where id = ?", params![rid])?.ok_or_else(|| Bad("Exécution introuvable".into()))?;
    need!(log_offset >= 0 && events_offset >= 0, "Offset invalide");
    let d = data().join("runs").join(rid.to_string());
    let (text, offset) = tail(&d.join("log.txt"), log_offset, run.s("status") == "running")?;
    let (lines, events_end) = tail(&d.join("events.jsonl"), events_offset, true)?;
    let events: Vec<Value> = lines.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    Ok(json!({"status": run.s("status"), "text": text, "offset": offset, "events": events, "events_offset": events_end}))
}

fn parsed(s: &str, empty: &str) -> R {
    Ok(serde_json::from_str(if s.is_empty() { empty } else { s })?)
}

pub fn state() -> R {
    // shortcut: 300 dernières exécutions seulement, paginer si l'historique devient long
    let mut runs = q(
        "select id, project_id, project, source, playbook, commit_sha, options, status, started_at, ended_at from runs order by id desc limit 300",
        params![],
    )?;
    let mut targets: HashMap<i64, Vec<Value>> = HashMap::new();
    for t in q("select * from run_hosts where run_id >= ? order by name", params![runs.last().map_or(0, |r| r.i("id"))])? {
        targets.entry(t.i("run_id")).or_default().push(Value::Object(t));
    }
    for r in &mut runs {
        let options = parsed(r.s("options"), "{}")?;
        let t = targets.remove(&r.i("id")).unwrap_or_default();
        r.insert("options".into(), options);
        r.insert("targets".into(), json!(t));
    }
    let mut projects = q("select id, source_id, path, playbooks, tags, env, vars from projects order by path", params![])?;
    for p in &mut projects {
        for k in ["playbooks", "tags", "env"] {
            let v = parsed(p.s(k), "[]")?;
            p.insert(k.into(), v);
        }
    }
    let mut hosts = q("select * from hosts order by name", params![])?;
    for h in &mut hosts {
        let v = parsed(h.s("check_info"), "{}")?;
        h.insert("check_info".into(), v);
        // Clé publique de la clé propre à l'hôte : à retrouver dans authorized_keys côté hôte.
        let pubkey = if h.s("key_file").is_empty() { String::new() } else { hosts::public_key(&crate::sources::expand(h.s("key_file"))) };
        h.insert("key_pub".into(), json!(pubkey));
    }
    let used: BTreeSet<&str> = projects.iter().flat_map(|p| p["env"].as_array().into_iter().flatten().filter_map(Value::as_str)).collect();
    let shell_env: Vec<&str> = used.into_iter().filter(|n| std::env::var_os(n).is_some_and(|v| !v.is_empty())).collect();
    Ok(json!({
        "sources": q("select id, name, kind, location, branch, commit_sha, dirty, synced_at, error, token != '' has_token from sources order by name", params![])?,
        "projects": projects, "hosts": hosts, "runs": runs,
        "run_count": one("select count(*) n from runs", params![])?.map_or(0, |r| r.i("n")),
        "env": q("select name from env order by name", params![])?.iter().map(|r| r.s("name").to_string()).collect::<Vec<_>>(), // valeurs jamais envoyées au navigateur
        "shell_env": shell_env,
        "ansible": hosts::ansible_version(), "ssh_key": hosts::ssh_key(), "version": env!("CARGO_PKG_VERSION"),
    }))
}

pub fn activity() -> R {
    Ok(json!(q("select * from activity order by id desc limit 500", params![])?))
}
