//! Sources (dossier local ou dépôt Git), lecture des projets qu'elles contiennent.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::Engine;
use rusqlite::params;
use serde_json::{Value, json};

use crate::{Bad, Get, R, Row, data, hosts, log, lossy, now, one, q, st, x};

// ---------- Git ----------

pub fn git(args: &[&str], cwd: Option<&Path>, token: &str) -> R<String> {
    let mut c = Command::new("git");
    // credential.helper vide : sinon un trousseau peut ouvrir une fenêtre et bloquer la requête
    c.args(["-c", "credential.helper="]).args(args).env("GIT_TERMINAL_PROMPT", "0").env(
        "GIT_SSH_COMMAND",
        "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
    );
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    if !token.is_empty() {
        // En-tête passé par l'environnement : le jeton n'apparaît ni dans argv ni dans .git/config.
        // Basic + jeton en mot de passe : accepté par GitHub comme par Forgejo.
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
        c.env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.extraHeader")
            .env("GIT_CONFIG_VALUE_0", format!("Authorization: Basic {basic}"));
    }
    let r = crate::run(c, 300, "git : délai de 5 minutes dépassé")?;
    let err = lossy(&r.stderr);
    re!(DENIED, r"could not read Username|Authentication failed|error: 40[134]|Permission denied \(publickey");
    need!(
        r.status.success() || !DENIED.is_match(&err),
        "Accès refusé : dépôt introuvable, ou privé sans jeton ou clé SSH valide"
    );
    need!(r.status.success(), "{}", err.trim().lines().last().unwrap_or("git a échoué"));
    Ok(lossy(&r.stdout).trim().to_string())
}

// ---------- Lecture des projets ----------

const SKIP_DIRS: [&str; 12] = [
    "roles", "group_vars", "host_vars", "collections", "molecule", "tasks", "handlers", "templates", "files", "vars",
    "defaults", "meta",
];
re!(IS_PLAY, r"(?m)^(?:-\s+|\s+)(?:hosts|(?:ansible\.builtin\.)?import_playbook)\s*:");
re!(TOP_LIST, r"(?m)^- ");
re!(PLAY_NAME, r"(?m)^-\s+name:\s*(.+?)\s*$");
re!(TAGS, r"(?m)^\s*tags:\s*(\[[^\]\n]*\]|[\w.-]+)\s*$");
re!(ENV_LOOKUP, r#"lookup\(\s*['"](?:ansible\.builtin\.)?env['"]\s*,\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]"#);
re!(LOCAL_FILE, r"[-.]local\.ya?ml$");

pub fn read(p: &Path) -> String {
    lossy(&fs::read(p).unwrap_or_default())
}

fn rel(p: &Path, root: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().into_owned()
}

fn entries(dir: &Path) -> Vec<fs::DirEntry> {
    let mut v: Vec<_> = fs::read_dir(dir).map(|rd| rd.flatten().collect()).unwrap_or_default();
    v.sort_by_key(|e| e.file_name());
    v
}

fn is_dir(e: &fs::DirEntry) -> bool {
    e.file_type().is_ok_and(|t| t.is_dir()) // lien symbolique vers un dossier : non suivi
}

/// Fichiers d'un dossier (sans suivre les liens de dossiers ni entrer dans .git).
fn walk_all(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in entries(dir) {
        if is_dir(&e) {
            if e.file_name() != ".git" {
                walk_all(&e.path(), out);
            }
        } else if e.path().is_file() {
            out.push(e.path());
        }
    }
}

/// Fichiers d'un dossier dont le nom vérifie `pred`, triés.
fn glob(dir: &Path, pred: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    entries(dir).into_iter().filter(|e| pred(&e.file_name().to_string_lossy())).map(|e| e.path()).filter(|p| p.is_file()).collect()
}

/// Chemins relatifs des playbooks : liste YAML de premier niveau avec hosts: ou import_playbook:.
pub fn scan(root: &Path) -> Vec<String> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
        let mut dirs = vec![];
        for e in entries(dir) {
            let (name, path) = (e.file_name().to_string_lossy().into_owned(), e.path());
            if is_dir(&e) {
                if !SKIP_DIRS.contains(&name.as_str()) && !name.starts_with('.') && name != "node_modules" {
                    dirs.push(path);
                }
            } else if (name.ends_with(".yml") || name.ends_with(".yaml")) && path.is_file() {
                let text = read(&path);
                if TOP_LIST.is_match(&text) && IS_PLAY.is_match(&text) {
                    out.push(rel(&path, root));
                }
            }
        }
        for d in dirs {
            walk(&d, root, out);
        }
    }
    let mut out = vec![];
    walk(root, root, &mut out);
    out
}

/// (playbooks, tags, variables d'environnement) d'un projet, en JSON pour la base.
pub fn analyse(d: &Path, files: &[String]) -> (String, String, String) {
    let (mut playbooks, mut tags, mut env) = (vec![], BTreeSet::new(), BTreeSet::new());
    for f in files {
        let text = read(&d.join(f));
        let title = PLAY_NAME.captures(&text).map(|m| m[1].trim_matches(['\'', '"']).to_string()).unwrap_or_default();
        playbooks.push(json!({"file": f, "title": title}));
        for m in TAGS.captures_iter(&text) {
            for t in m[1].trim_matches(['[', ']']).split(',') {
                let t = t.trim_matches([' ', '\'', '"']);
                if !t.is_empty() {
                    tags.insert(t.to_string());
                }
            }
        }
    }
    let mut all = vec![];
    walk_all(d, &mut all);
    for p in all.iter().filter(|p| p.extension().is_some_and(|e| e == "yml" || e == "yaml" || e == "j2")) {
        env.extend(ENV_LOOKUP.captures_iter(&read(p)).map(|c| c[1].to_string()));
    }
    tags.remove("always");
    tags.remove("never");
    (json!(playbooks).to_string(), json!(tags).to_string(), json!(env).to_string())
}

fn template_of(d: &Path) -> String {
    glob(&d.join("group_vars"), |n| n.ends_with(".example")).first().map(|p| read(p)).unwrap_or_default()
}

/// Valeurs locales de départ : le 90-local.yml existant du projet, sinon son modèle .example.
fn initial_vars(d: &Path) -> String {
    glob(&d.join("group_vars/all"), |n| n.ends_with("-local.yml")).first().map_or_else(|| template_of(d), |p| read(p))
}

/// Hôtes d'un inventory.ini : [groupe] puis « nom clé=valeur … ».
pub fn parse_inventory(text: &str) -> Vec<Value> {
    let (mut hosts, mut group): (Vec<Value>, String) = (vec![], String::new());
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(['#', ';']) {
            continue;
        }
        if line.starts_with('[') {
            group = line.trim_matches(['[', ']']).to_string();
            continue;
        }
        if group.contains(':') {
            continue; // [x:vars] / [x:children]
        }
        let Some((name, pairs)) = shlex::split(line).and_then(|w| w.split_first().map(|(n, p)| (n.clone(), p.to_vec()))) else {
            continue;
        };
        let i = hosts.iter().position(|h| h["name"] == name.as_str()).unwrap_or_else(|| {
            hosts.push(json!({"name": name, "address": name, "port": 22, "user": "", "key_file": "", "groups": [], "vars": {}}));
            hosts.len() - 1
        });
        let h = &mut hosts[i];
        let groups = h["groups"].as_array_mut().unwrap();
        if !group.is_empty() && group != "all" && group != "ungrouped" && !groups.iter().any(|g| g == group.as_str()) {
            groups.push(json!(group));
        }
        for kv in &pairs {
            let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
            match k {
                "ansible_host" => h["address"] = json!(v),
                "ansible_port" if v.parse::<u16>().is_ok() => h["port"] = json!(v.parse::<u16>().unwrap()),
                "ansible_user" => h["user"] = json!(v),
                "ansible_ssh_private_key_file" => h["key_file"] = json!(v),
                "" => {}
                _ => h["vars"][k] = json!(v),
            }
        }
    }
    hosts
}

// ---------- Sources ----------

pub fn source_root(kind: &str, location: &str, id: i64) -> PathBuf {
    if kind == "local" { PathBuf::from(location) } else { data().join("repos").join(id.to_string()) }
}

fn get_source(sid: i64) -> R<Row> {
    one("select * from sources where id = ?", params![sid])?.ok_or_else(|| Bad("Source introuvable".into()))
}

/// Clone ou met à jour la source ; renvoie (commit, modifications locales).
fn fetch(s: &Row, root: &Path) -> R<(Option<String>, bool)> {
    let (branch, token) = (s.s("branch"), s.s("token"));
    if s.s("kind") == "git" {
        if root.join(".git").is_dir() {
            git(&["fetch", "--depth", "1", "origin", if branch.is_empty() { "HEAD" } else { branch }], Some(root), token)?;
            git(&["reset", "--hard", "FETCH_HEAD"], Some(root), "")?;
        } else {
            let _ = fs::remove_dir_all(root);
            let dest = root.to_string_lossy();
            let mut args = vec!["clone", "--depth", "1"];
            if !branch.is_empty() {
                args.extend(["--branch", branch]);
            }
            args.extend(["--", s.s("location"), &dest]);
            git(&args, None, token)?;
        }
    }
    need!(root.is_dir(), "Dossier introuvable : {}", root.display());
    if !root.join(".git").exists() {
        return Ok((None, false));
    }
    let sha = git(&["rev-parse", "--short", "HEAD"], Some(root), "")?;
    // --no-optional-locks : ne touche pas à l'index d'un dépôt que tu utilises en parallèle
    let dirty = git(&["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"], Some(root), "")?;
    Ok((Some(sha), !dirty.is_empty()))
}

pub fn sync_source(sid: i64) -> R {
    let s = get_source(sid)?;
    let root = source_root(s.s("kind"), s.s("location"), sid);
    let (sha, dirty) = fetch(&s, &root).inspect_err(|e| {
        let _ = x("update sources set error = ? where id = ?", params![e.0, sid]);
        log("error", format!("Source « {} » : {}", s.s("name"), e.0));
    })?;
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for path in scan(&root) {
        let (d, f) = path.rsplit_once('/').unwrap_or(("", &path));
        found.entry(d.to_string()).or_default().push(f.to_string());
    }
    for (path, files) in &found {
        let (pb, tags, env) = analyse(&root.join(path), files);
        match one("select id from projects where source_id = ? and path = ?", params![sid, path])? {
            Some(cur) => x("update projects set playbooks = ?, tags = ?, env = ? where id = ?", params![pb, tags, env, cur.i("id")])?,
            None => x(
                "insert into projects (source_id, path, playbooks, tags, env, vars) values (?, ?, ?, ?, ?, ?)",
                params![sid, path, pb, tags, env, initial_vars(&root.join(path))],
            )?,
        };
    }
    for p in q("select id, path from projects where source_id = ?", params![sid])? {
        if !found.contains_key(p.s("path")) {
            x("delete from projects where id = ?", params![p.i("id")])?;
        }
    }
    x(
        "update sources set commit_sha = ?, dirty = ?, synced_at = ?, error = null where id = ?",
        params![sha, dirty, now(), sid],
    )?;
    let at = sha.map(|c| format!(" @ {c}")).unwrap_or_default();
    log("info", format!("Source « {} » lue : {} projet(s){at}{}", s.s("name"), found.len(), if dirty { ", modifications locales" } else { "" }));
    Ok(json!({"ok": true}))
}

pub fn expand(p: &str) -> PathBuf {
    match (p.strip_prefix('~'), std::env::var_os("HOME")) {
        (Some(rest), Some(home)) if rest.is_empty() || rest.starts_with('/') => PathBuf::from(home).join(rest.trim_start_matches('/')),
        _ => PathBuf::from(p),
    }
}

pub fn add_source(b: &Value) -> R {
    let [name, kind, mut location, mut branch, mut token] =
        ["name", "kind", "location", "branch", "token"].map(|k| st(b.get(k)).trim().to_string());
    need!(!name.is_empty(), "Nom requis");
    if kind == "local" {
        let path = expand(&location);
        need!(path.is_absolute() && path.is_dir(), "Dossier introuvable : chemin absolu attendu");
        location = path.canonicalize()?.to_string_lossy().into_owned();
        branch.clear();
        token.clear();
    } else {
        need!(kind == "git", "Type de source inconnu");
        re!(HTTPS, r"^https://[^\s@]+$");
        re!(SSH, r"^(ssh://)?[\w.-]+@[\w.-]+[:/][\w./~-]+$");
        re!(BRANCH, r"^[\w.][\w./-]*$");
        need!(HTTPS.is_match(&location) || SSH.is_match(&location), "URL HTTPS (sans identifiants) ou SSH (git@hôte:chemin) attendue");
        need!(token.is_empty() || location.starts_with("https://"), "Le jeton ne sert qu’avec une URL HTTPS");
        need!(branch.is_empty() || BRANCH.is_match(&branch), "Branche invalide");
    }
    let sid = x("insert into sources (name, kind, location, branch, token) values (?, ?, ?, ?, ?)", params![name, kind, location, branch, token])?;
    if let Err(e) = sync_source(sid) {
        delete_source(sid)?; // première lecture ratée : rien n'est gardé, le formulaire conserve ses valeurs
        return Err(e);
    }
    log("info", format!("Source ajoutée : « {name} » ({location})"));
    Ok(json!({"id": sid}))
}

pub fn delete_source(sid: i64) -> R {
    let s = get_source(sid)?;
    x("delete from sources where id = ?", params![sid])?;
    if s.s("kind") == "git" {
        let _ = fs::remove_dir_all(data().join("repos").join(sid.to_string())); // jamais le dossier d'une source locale
    }
    log("info", format!("Source retirée : « {} »", s.s("name")));
    Ok(json!({"ok": true}))
}

// ---------- Projets ----------

pub fn project_row(pid: i64) -> R<(Row, PathBuf)> {
    let p = one(
        "select p.*, s.kind, s.location, s.name source_name, s.commit_sha from projects p join sources s on s.id = p.source_id where p.id = ?",
        params![pid],
    )?
    .ok_or_else(|| Bad("Projet introuvable".into()))?;
    let root = source_root(p.s("kind"), p.s("location"), p.i("source_id"));
    Ok((p, root))
}

fn project_file(d: &Path, f: &str) -> String {
    let p = d.join(f);
    if p.is_file() { read(&p) } else { String::new() }
}

pub fn project_detail(pid: i64) -> R {
    let (p, root) = project_row(pid)?;
    let d = root.join(p.s("path"));
    let mut vars = vec![];
    walk_all(&d.join("group_vars"), &mut vars);
    vars.sort();
    let defaults: Vec<Value> = vars
        .iter()
        .filter(|f| f.extension().is_some_and(|e| e == "yml" || e == "yaml"))
        .filter(|f| !LOCAL_FILE.is_match(&f.file_name().unwrap_or_default().to_string_lossy()))
        .map(|f| json!({"path": rel(f, &d), "text": read(f)}))
        .collect();
    Ok(json!({
        "dir": d.to_string_lossy(), "readme": project_file(&d, "README.md"), "defaults": defaults, "template": template_of(&d),
        "requirements": d.join("requirements.yml").is_file(), "inventory": parse_inventory(&project_file(&d, "inventory.ini")),
    }))
}

pub fn save_vars(pid: i64, b: &Value) -> R {
    let (p, _) = project_row(pid)?;
    x("update projects set vars = ? where id = ?", params![st(b.get("vars")), pid])?;
    log("info", format!("Variables locales enregistrées : {}", p.s("path")));
    Ok(json!({"ok": true}))
}

pub fn import_hosts(pid: i64) -> R {
    let (p, root) = project_row(pid)?;
    let found = parse_inventory(&project_file(&root.join(p.s("path")), "inventory.ini"));
    need!(!found.is_empty(), "Aucun hôte dans inventory.ini");
    let existing: HashSet<String> = q("select name from hosts", params![])?.iter().map(|h| h.s("name").to_string()).collect();
    let (mut created, mut skipped) = (vec![], vec![]);
    for h in found {
        let name = h["name"].as_str().unwrap_or_default().to_string();
        if existing.contains(&name) {
            skipped.push(name);
            continue;
        }
        let groups: Vec<&str> = h["groups"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let vars: Vec<String> = h["vars"].as_object().into_iter().flatten().map(|(k, v)| format!("{k}: {v}")).collect();
        hosts::save_host(&json!({
            "name": name, "address": h["address"], "port": h["port"], "user": h["user"], "key_file": h["key_file"],
            "groups": groups.join(","), "vars": vars.join("\n"),
        }))?;
        created.push(name);
    }
    log("info", format!("Import inventory.ini de {} : {} créé(s), {} déjà présent(s)", p.s("path"), created.len(), skipped.len()));
    Ok(json!({"created": created, "skipped": skipped}))
}
