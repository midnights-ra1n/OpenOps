//! cargo test : reprise des tests du serveur Python, plus les étapes du plugin.
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::params;
use serde_json::{Value, json};

use crate::*;

static LOCK: Mutex<()> = Mutex::new(()); // DATA est global : un test à la fois

struct Env {
    tmp: PathBuf,
    src: PathBuf,
    sid: i64,
    _guard: MutexGuard<'static, ()>,
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.tmp);
    }
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (path, text) in files {
        fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        fs::write(root.join(path), text).unwrap();
    }
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(d: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for e in fs::read_dir(d).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() { walk(&e.path(), out) } else { out.insert(e.path(), fs::read(e.path()).unwrap()); }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, &mut out);
    out
}

fn setup() -> Env {
    let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = std::env::temp_dir().join(format!("openops-test-{}-{}", std::process::id(), epoch()));
    *DATA.write().unwrap() = tmp.join("data");
    init().unwrap();
    let src = tmp.join("playbooks");
    write(&src, &[
        ("web/base/playbook.yml", "---\n- name: Prépare le serveur\n  hosts: all\n  gather_facts: false\n  roles:\n    - role: hello\n      tags: [hello, always]\n    - role: hello\n      tags: [ssh]\n"),
        ("web/base/bootstrap.yml", "- name: Bootstrap\n  hosts: all\n  tasks: []\n"),
        ("web/base/roles/hello/tasks/main.yml", "- name: Salue\n  debug:\n    msg: \"{{ greeting }} {{ who }} {{ token }}\"\n"),
        ("web/base/group_vars/all/10-defaults.yml", "greeting: bonsoir\nwho: defaut\ntoken: \"{{ lookup('ansible.builtin.env', 'OPENOPS_TEST_TOKEN') }}\"\n"),
        ("web/base/group_vars/all/90-local.yml", "who: source\n"),
        ("web/base/group_vars/all.local.yml.example", "who: CHANGE_ME\n"),
        ("web/base/inventory.ini", "[servers]\nnas ansible_host=10.0.0.5 ansible_port=2222 ansible_ssh_private_key_file=~/.ssh/k\n# commentaire\nlocal ansible_connection=local\n[servers:vars]\nx=1\n"),
        ("web/slow/playbook.yml", "- hosts: all\n  gather_facts: false\n  tasks:\n    - command: sleep 30\n"),
        ("requirements.yml", "- src: geerlingguy.docker\n"),
        ("docker-compose.yml", "services:\n  app:\n    extra_hosts:\n      - \"a:1\"\n"),
    ]);
    let sid = sources::add_source(&json!({"name": "perso", "kind": "local", "location": src.to_string_lossy()})).unwrap()["id"].as_i64().unwrap();
    Env { tmp, src, sid, _guard: guard }
}

fn project(path: &str) -> Value {
    runs::state().unwrap()["projects"].as_array().unwrap().iter().find(|p| p["path"] == path).unwrap().clone()
}

fn wait(rid: i64, secs: u64) -> String {
    for _ in 0..secs * 10 {
        let st = one("select status from runs where id = ?", params![rid]).unwrap().unwrap().s("status").to_string();
        if st != "running" {
            return st;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    "running".into()
}

fn has_ansible() -> bool {
    hosts::ansible_version().is_some()
}

#[test]
fn iso_dates() {
    assert_eq!(iso(0), "1970-01-01T00:00:00Z");
    assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
    assert_eq!(iso(1_795_878_057), "2026-11-28T15:00:57Z");
}

#[test]
fn scan_and_analyse() {
    let _e = setup();
    let st = runs::state().unwrap();
    let paths: Vec<&str> = st["projects"].as_array().unwrap().iter().map(|p| p["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["web/base", "web/slow"]);
    let base = project("web/base");
    assert_eq!(base["playbooks"], json!([{"file": "bootstrap.yml", "title": "Bootstrap"}, {"file": "playbook.yml", "title": "Prépare le serveur"}]));
    assert_eq!(base["tags"], json!(["hello", "ssh"]));
    assert_eq!(base["env"], json!(["OPENOPS_TEST_TOKEN"]));
    assert_eq!(base["vars"], "who: source\n"); // 90-local.yml existant repris tel quel
    let detail = sources::project_detail(base["id"].as_i64().unwrap()).unwrap();
    assert_eq!(detail["template"], "who: CHANGE_ME\n");
    assert_eq!(detail["defaults"].as_array().unwrap().iter().map(|d| d["path"].clone()).collect::<Vec<_>>(), [json!("group_vars/all/10-defaults.yml")]); // 90-local jamais exposé
}

#[test]
fn parse_inventory_and_import() {
    let e = setup();
    let hosts = sources::parse_inventory(&fs::read_to_string(e.src.join("web/base/inventory.ini")).unwrap());
    assert_eq!(hosts[0], json!({"name": "nas", "address": "10.0.0.5", "port": 2222, "user": "", "key_file": "~/.ssh/k", "groups": ["servers"], "vars": {}}));
    assert_eq!(hosts[1]["vars"], json!({"ansible_connection": "local"}));
    let pid = project("web/base")["id"].as_i64().unwrap();
    assert_eq!(sources::import_hosts(pid).unwrap(), json!({"created": ["nas", "local"], "skipped": []}));
    assert_eq!(sources::import_hosts(pid).unwrap()["skipped"], json!(["nas", "local"]));
}

#[test]
fn recap() {
    let log = "web1                       : ok=2    changed=1    unreachable=0    failed=0    skipped=0\nweb2 : ok=0 changed=0 unreachable=1 failed=0\ndb : ok=1 changed=0 unreachable=0 failed=1\n";
    let r = runs::recap(log);
    assert_eq!((r["web1"], r["web2"], r["db"]), ("ok", "unreachable", "failed"));
}

#[test]
fn validation() {
    let _e = setup();
    let bad: Vec<Box<dyn Fn() -> R>> = vec![
        Box::new(|| hosts::save_host(&json!({"name": "../evil", "address": "x"}))),
        Box::new(|| hosts::save_host(&json!({"name": "a", "address": "x", "groups": "all"}))),
        Box::new(|| hosts::save_host(&json!({"name": "a", "address": "x", "port": "abc"}))),
        Box::new(|| sources::add_source(&json!({"name": "a", "kind": "git", "location": "file:///etc"}))),
        Box::new(|| sources::add_source(&json!({"name": "a", "kind": "git", "location": "https://moi:secret@github.com/a/b.git"}))),
        Box::new(|| sources::add_source(&json!({"name": "a", "kind": "git", "location": "https://github.com/a/b.git", "branch": "--upload-pack=x"}))),
        Box::new(|| sources::add_source(&json!({"name": "a", "kind": "git", "location": "git@github.com:a/b.git", "token": "x"}))),
        Box::new(|| sources::add_source(&json!({"name": "a", "kind": "local", "location": "relatif/chemin"}))),
        Box::new(|| hosts::save_env(&json!({"name": "A B", "value": "x"}))),
    ];
    for (i, call) in bad.iter().enumerate() {
        assert!(call().is_err(), "cas {i} accepté");
    }
}

#[test]
fn delete_local_source_keeps_folder() {
    let e = setup();
    let before = snapshot(&e.src);
    sources::delete_source(e.sid).unwrap();
    assert_eq!(snapshot(&e.src), before);
    assert_eq!(runs::state().unwrap()["projects"], json!([]));
}

#[test]
fn http_guards() {
    let _e = setup();
    let cookie = format!("theme=x; {}={}", auth::COOKIE, auth::new_session("test"));
    let call = |method, url, host, ctype, body: &str| {
        let (code, data, _, _) = respond(method, url, host, &cookie, ctype, body.as_bytes());
        (code, serde_json::from_slice::<Value>(&data).unwrap_or(Value::Null))
    };
    assert_eq!(call("POST", "/api/hosts", "evil.example", "application/json", "{}").0, 403);
    assert_eq!(call("POST", "/api/hosts", "192.168.1.10:8077", "application/json", "{}").0, 400);
    assert_eq!(call("POST", "/api/hosts", "[::1]:8077", "application/json", "{}").0, 400);
    assert_eq!(call("POST", "/api/hosts", "localhost:8077", "text/plain", "{}").0, 415);
    assert_eq!(call("POST", "/api/hosts", "127.0.0.1:8077", "application/json; charset=utf-8", "{}").0, 400);
    assert_eq!(call("POST", "/api/hosts", "localhost", "application/json", "[]").0, 400);
    assert_eq!(call("GET", "/api/nope", "localhost", "", "").0, 404);
    assert_eq!(call("GET", "/api/runs/abc", "localhost", "", "").0, 404);
    // sans session : interface servie, API refusée ; identifiant invalide refusé avant PAM
    assert_eq!(respond("GET", "/api/state", "localhost", "", "", b"").0, 401);
    assert_eq!(respond("GET", "/api/state", "localhost", "openops_session=faux", "", b"").0, 401);
    assert_eq!(respond("GET", "/", "localhost", "", "", b"").0, 200);
    assert_eq!(respond("POST", "/api/login", "localhost", "", "application/json", br#"{"user":"a;rm","password":"x"}"#).0, 400);
    hosts::save_env(&json!({"name": "SECRET_X", "value": "ne-doit-pas-sortir"})).unwrap();
    let (code, body) = call("GET", "/api/state", "localhost", "", "");
    assert_eq!(code, 200);
    assert!(!body.to_string().contains("ne-doit-pas-sortir"));
    assert_eq!(body["env"], json!(["SECRET_X"]));
    assert_eq!(body["user"], "test");
    let (code, _, _, set) = respond("POST", "/api/logout", "localhost", &cookie, "application/json", b"{}");
    assert!(code == 200 && set.unwrap().contains("Max-Age=0"));
    assert_eq!(call("GET", "/api/state", "localhost", "", "").0, 401);
}

#[test]
fn run_uses_local_vars_env_steps_and_never_touches_source() {
    if !has_ansible() {
        return eprintln!("ansible-playbook absent : test ignoré");
    }
    let e = setup();
    let before = snapshot(&e.src);
    let base = project("web/base");
    let hid = hosts::save_host(&json!({"name": "local", "address": "127.0.0.1", "vars": "ansible_connection: local\nansible_python_interpreter: auto_silent\n"})).unwrap()["id"].as_i64().unwrap();
    hosts::save_env(&json!({"name": "OPENOPS_TEST_TOKEN", "value": "jeton42"})).unwrap();
    let rid = runs::start_run(&json!({"project_id": base["id"], "playbook": "playbook.yml", "host_ids": [hid], "vars": "who: openops\n", "tags": ["hello"], "ssh_password": "pw"})).unwrap()["id"].as_i64().unwrap();
    let st = wait(rid, 60);
    let live = runs::run_live(rid, 0, 0).unwrap();
    let log = live["text"].as_str().unwrap();
    assert_eq!(st, "ok", "{log}");
    assert!(log.contains("bonsoir openops jeton42"), "{log}"); // 90-local de la source ignoré, env injecté
    assert!(!log.contains("pw\n") && !log.contains("\"pw\""));
    assert_eq!(runs::run_detail(rid).unwrap()["targets"][0]["status"], "ok");
    assert_eq!(project("web/base")["vars"], "who: openops\n");
    // Étapes : préparation puis playbook, avec la tâche du rôle et le bilan du plugin
    let ev = live["events"].as_array().unwrap();
    let phases: Vec<String> = ev.iter().filter(|e| e["e"] == "phase").map(|e| format!("{}:{}", e["id"].as_str().unwrap(), e["state"].as_str().unwrap())).collect();
    assert_eq!(phases, ["prepare:running", "prepare:ok", "playbook:running", "playbook:ok"]);
    assert!(ev.iter().any(|e| e["e"] == "task" && e["name"].as_str().unwrap().ends_with("Salue")), "{ev:?}");
    assert!(ev.iter().any(|e| e["e"] == "host" && e["host"] == "local" && e["status"] == "ok"));
    assert_eq!(ev.iter().find(|e| e["e"] == "stats").unwrap()["hosts"]["local"]["failures"], 0);
    let run_dir = data().join("runs").join(rid.to_string());
    assert!(!run_dir.join("secrets.json").exists());
    assert!(!run_dir.join("src").exists());
    assert_eq!(snapshot(&e.src), before);
}

#[test]
fn cancel() {
    if !has_ansible() {
        return eprintln!("ansible-playbook absent : test ignoré");
    }
    let _e = setup();
    let slow = project("web/slow");
    let hid = hosts::save_host(&json!({"name": "local", "address": "127.0.0.1", "vars": "ansible_connection: local\n"})).unwrap()["id"].as_i64().unwrap();
    let rid = runs::start_run(&json!({"project_id": slow["id"], "playbook": "playbook.yml", "host_ids": [hid]})).unwrap()["id"].as_i64().unwrap();
    for _ in 0..100 {
        // attend que la tâche sleep tourne vraiment
        if runs::run_live(rid, 0, 0).unwrap()["events"].as_array().unwrap().iter().any(|e| e["e"] == "start") {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    runs::cancel_run(rid).unwrap();
    assert_eq!(wait(rid, 15), "cancelled");
    assert_eq!(runs::run_detail(rid).unwrap()["targets"][0]["status"], "cancelled");
    let ev = runs::run_live(rid, 0, 0).unwrap()["events"].clone();
    assert!(ev.as_array().unwrap().iter().any(|e| e["e"] == "phase" && e["id"] == "playbook" && e["state"] == "cancelled"));
}

#[test]
fn host_test_reads_system() {
    if !has_ansible() {
        return eprintln!("ansible absent : test ignoré");
    }
    let _e = setup();
    let hid = hosts::save_host(&json!({"name": "local", "address": "127.0.0.1", "vars": "ansible_connection: local\n"})).unwrap()["id"].as_i64().unwrap();
    let r = hosts::test_host(hid, &json!({})).unwrap();
    assert_eq!(r["status"], "ok", "{r}");
    assert!(!r["os"].as_str().unwrap().is_empty());
    assert!(!data().join("checks").join(hid.to_string()).exists());
}

#[test]
fn pasted_key_is_stored_checked_and_removed() {
    let e = setup();
    let keygen = |name: &str, pass: &str| {
        let k = e.tmp.join(name);
        assert!(std::process::Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", pass, "-f"]).arg(&k).status().unwrap().success());
        fs::read_to_string(k).unwrap()
    };
    let host = |key: &str| hosts::save_host(&json!({"name": "vps", "address": "10.0.0.9", "key_text": key.replace('\n', "\r\n")}));
    assert!(host("pas une clé").is_err());
    assert!(host(&keygen("protegee", "secret")).is_err(), "phrase de passe refusée");
    assert!(one("select id from hosts", params![]).unwrap().is_none(), "rien en base après un refus");

    let hid = host(&keygen("ok", "")).unwrap()["id"].as_i64().unwrap();
    let kf = one("select key_file from hosts where id = ?", params![hid]).unwrap().unwrap().s("key_file").to_string();
    assert_eq!(PathBuf::from(&kf), data().join("keys").join(format!("host-{hid}")));
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(fs::metadata(&kf).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::read_dir(data().join("keys")).unwrap().count(), 1, "pas de fichier temporaire oublié");
    let key_pub = runs::state().unwrap()["hosts"][0]["key_pub"].as_str().unwrap().to_string();
    assert_eq!(key_pub, fs::read_to_string(e.tmp.join("ok.pub")).unwrap().trim(), "clé publique affichée = celle de la clé collée");

    // Modifier sans recoller garde la clé ; supprimer l'hôte supprime la clé.
    hosts::save_host(&json!({"id": hid, "name": "vps", "address": "10.0.0.9", "key_file": kf})).unwrap();
    assert!(Path::new(&kf).exists());
    hosts::delete_host(hid).unwrap();
    assert!(!Path::new(&kf).exists());
}
