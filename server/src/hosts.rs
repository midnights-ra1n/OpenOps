//! Hôtes, inventaire généré, test de connexion, variables d'environnement.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use rusqlite::params;
use serde_json::{Map, Value, json};

use crate::{Bad, Get, R, Row, data, log, lossy, now, one, q, st, x};

pub const PLUGIN: &str = include_str!("openops_events.py");

re!(HOST_NAME, r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$");
re!(GROUP, r"^[A-Za-z_][A-Za-z0-9_]*$");
re!(pub ENV_NAME, r"^[A-Za-z_][A-Za-z0-9_]*$");

/// Environnement d'ansible : celui du serveur, surchargé par les variables enregistrées dans OpenOps.
pub fn run_env() -> R<Vec<(String, String)>> {
    let mut env: Vec<(String, String)> =
        q("select name, value from env", params![])?.iter().map(|r| (r.s("name").into(), r.s("value").into())).collect();
    for (k, v) in [("ANSIBLE_NOCOLOR", "1"), ("ANSIBLE_FORCE_COLOR", "0"), ("ANSIBLE_RETRY_FILES_ENABLED", "0"), ("PYTHONUNBUFFERED", "1")] {
        env.push((k.into(), v.into()));
    }
    Ok(env)
}

/// « ansible [core 2.16.3] », lu une fois ; None si ansible n'est pas installé.
pub fn ansible_version() -> Option<String> {
    static V: OnceLock<Option<String>> = OnceLock::new();
    V.get_or_init(|| {
        let mut c = Command::new("ansible-playbook");
        c.arg("--version");
        let out = crate::run(c, 30, "").ok().filter(|o| o.status.success())?;
        lossy(&out.stdout).lines().next().map(|l| l.replace("ansible-playbook", "ansible").trim().to_string())
    })
    .clone()
}

/// Clé publique SSH de l'utilisateur qui fait tourner OpenOps : à copier dans authorized_keys des hôtes.
pub fn ssh_key() -> String {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"]
        .iter()
        .find_map(|f| fs::read_to_string(home.join(".ssh").join(f)).ok())
        .map(|k| k.trim().to_string())
        .unwrap_or_default()
}

pub fn save_host(b: &Value) -> R {
    let [name, address, user, key_file] = ["name", "address", "user", "key_file"].map(|k| st(b.get(k)).trim().to_string());
    let groups_raw = st(b.get("groups"));
    let groups: Vec<&str> = groups_raw.split(',').map(str::trim).filter(|g| !g.is_empty()).collect();
    let port = int_field(b, "port", 22)?;
    need!(HOST_NAME.is_match(&name), "Nom invalide : lettres, chiffres, point, tiret ou souligné");
    need!(!address.is_empty() && !address.contains(char::is_whitespace), "Adresse requise, sans espace");
    re!(USER, r"^[\w.@-]+$");
    need!(user.is_empty() || USER.is_match(&user), "Utilisateur invalide");
    need!(!key_file.chars().any(|c| (c as u32) < 0x20), "Chemin de clé invalide");
    need!(0 < port && port < 65536, "Port invalide");
    need!(
        groups.iter().all(|g| GROUP.is_match(g) && *g != "all" && *g != "ungrouped"),
        "Groupe invalide : lettres, chiffres et souligné, ni « all » ni « ungrouped »"
    );
    let (vars, notes, groups) = (st(b.get("vars")), st(b.get("notes")), groups.join(","));
    let id = int_field(b, "id", 0)?;
    // Clé collée dans l'interface : vérifiée avant toute écriture en base, rangée sous data/keys/host-<id>.
    let pasted = st(b.get("key_text")).replace("\r\n", "\n").trim().to_string();
    let pending = if pasted.is_empty() { None } else { Some(store_key(&pasted)?) };
    let id = save_host_row(id, [&name, &address, &user, &key_file, &groups, &vars, &notes], port)?;
    let managed = data().join("keys").join(format!("host-{id}"));
    if let Some(tmp) = pending {
        fs::rename(tmp, &managed)?;
        x("update hosts set key_file = ? where id = ?", params![managed.to_string_lossy(), id])?;
    } else if key_file != managed.to_string_lossy() {
        let _ = fs::remove_file(&managed); // clé personnalisée retirée ou remplacée par un chemin
    }
    Ok(json!({"id": id}))
}

/// Écrit la clé privée (0600) dans data/keys et vérifie qu'ssh peut la lire sans phrase de passe.
fn store_key(text: &str) -> R<PathBuf> {
    need!(text.starts_with("-----BEGIN ") && text.contains("PRIVATE KEY-----"), "Clé privée invalide : colle tout le bloc « -----BEGIN … PRIVATE KEY----- »");
    let dir = data().join("keys");
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let tmp = dir.join(format!("tmp-{}-{nanos}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?.write_all(format!("{text}\n").as_bytes())?;
    if public_key(&tmp).is_empty() {
        let _ = fs::remove_file(&tmp);
        need!(false, "Clé illisible par ssh, ou protégée par une phrase de passe (non prise en charge)");
    }
    Ok(tmp)
}

/// Clé publique d'une clé privée ; vide si ssh-keygen ne peut pas la lire.
pub fn public_key(private: &Path) -> String {
    let mut c = Command::new("ssh-keygen");
    c.arg("-y").arg("-f").arg(private);
    crate::run(c, 10, "").ok().filter(|o| o.status.success()).map(|o| lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

fn save_host_row(id: i64, [name, address, user, key_file, groups, vars, notes]: [&str; 7], port: i64) -> R<i64> {
    if id != 0 {
        x(
            "update hosts set name = ?, address = ?, port = ?, user = ?, key_file = ?, groups = ?, vars = ?, notes = ? where id = ?",
            params![name, address, port, user, key_file, groups, vars, notes, id],
        )?;
        log("info", format!("Hôte modifié : {name} ({address}:{port})"));
        return Ok(id);
    }
    let id = x(
        "insert into hosts (name, address, port, user, key_file, groups, vars, notes) values (?, ?, ?, ?, ?, ?, ?, ?)",
        params![name, address, port, user, key_file, groups, vars, notes],
    )?;
    log("info", format!("Hôte ajouté : {name} ({address}:{port})"));
    Ok(id)
}

fn int_field(b: &Value, k: &str, default: i64) -> R<i64> {
    crate::int(b.get(k), default)
}

pub fn delete_host(hid: i64) -> R {
    if let Some(h) = one("select name from hosts where id = ?", params![hid])? {
        x("delete from hosts where id = ?", params![hid])?;
        let _ = fs::remove_file(data().join("keys").join(format!("host-{hid}")));
        log("info", format!("Hôte supprimé : {}", h.s("name")));
    }
    Ok(json!({"ok": true}))
}

/// Inventaire JSON + host_vars/ à côté. Pas d'ansible_user : les playbooks choisissent leur utilisateur.
pub fn write_inventory(d: &Path, hosts: &[Row]) -> R<PathBuf> {
    fs::create_dir_all(d.join("host_vars"))?;
    let (mut all, mut children) = (Map::new(), Map::new());
    for h in hosts {
        let name = h.s("name");
        let mut hv = json!({"ansible_host": h.s("address"), "ansible_port": h.i("port")});
        if !h.s("key_file").is_empty() {
            hv["ansible_ssh_private_key_file"] = json!(h.s("key_file"));
        }
        all.insert(name.into(), hv);
        for g in h.s("groups").split(',').filter(|g| !g.is_empty()) {
            children.entry(g).or_insert_with(|| json!({"hosts": {}}))["hosts"][name] = Value::Null;
        }
        if !h.s("vars").trim().is_empty() {
            fs::write(d.join("host_vars").join(format!("{name}.yml")), h.s("vars"))?; // YAML brut, lu par Ansible
        }
    }
    let inv = d.join("inventory.json");
    fs::write(&inv, serde_json::to_string_pretty(&json!({"all": {"hosts": all, "children": children}}))?)?;
    Ok(inv)
}

/// Résultat de l'hôte `name` dans un fichier d'évènements du plugin.
pub fn host_event(events: &str, name: &str) -> Option<Value> {
    events.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find(|e| e["e"] == "host" && e["host"] == name)
}

/// Test de connexion. Avec `password` : dépose d'abord la clé d'OpenOps dans authorized_keys, puis teste par clé.
pub fn test_host(hid: i64, b: &Value) -> R {
    let h = one("select * from hosts where id = ?", params![hid])?.ok_or_else(|| Bad("Hôte introuvable".into()))?;
    let d = data().join("checks").join(hid.to_string());
    let _ = fs::remove_dir_all(&d);
    let inv = write_inventory(&d, std::slice::from_ref(&h))?;
    fs::create_dir_all(d.join("callback_plugins"))?;
    fs::write(d.join("callback_plugins/openops_events.py"), PLUGIN)?;
    // Une commande `ansible` ad hoc sur l'hôte ; son résultat va dans <step>.jsonl.
    let ansible = |step: &str, module: &str, args: &str| -> R<(Command, PathBuf)> {
        let events = d.join(format!("{step}.jsonl"));
        let mut c = Command::new("ansible");
        c.current_dir(&d)
            .args(["all", "-i"])
            .arg(&inv)
            .args(["-m", module, "-a", args])
            // forme « --opt=valeur » : une valeur qui commence par « -o » serait lue comme une option
            .arg("--ssh-common-args=-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10")
            .envs(run_env()?)
            .env("ANSIBLE_LOAD_CALLBACK_PLUGINS", "1")
            .env("ANSIBLE_CALLBACK_PLUGINS", d.join("callback_plugins"))
            .env("OPENOPS_EVENTS", &events);
        if !h.s("user").is_empty() {
            c.args(["-u", h.s("user")]);
        }
        Ok((c, events))
    };
    let outcome = |(c, events): (Command, PathBuf)| {
        let out = crate::run(c, 120, "Délai de 2 minutes dépassé");
        let ev = host_event(&fs::read_to_string(events).unwrap_or_default(), h.s("name"));
        let msg = |e: &Value| json!({"msg": e["msg"].as_str().unwrap_or_default()});
        match (out, ev) {
            (Err(e), _) => ("failed", json!({"msg": e.0})),
            (_, Some(e)) if e["status"] == "ok" || e["status"] == "changed" => ("ok", e["facts"].clone()),
            (_, Some(e)) if e["status"] == "unreachable" => ("unreachable", msg(&e)),
            (_, Some(e)) => ("failed", msg(&e)),
            (Ok(o), None) => {
                let err = lossy(&o.stderr);
                ("failed", json!({"msg": err.trim().lines().last().unwrap_or("Réponse illisible d’ansible")}))
            }
        }
    };
    let password = st(b.get("password"));
    let (status, info) = 'test: {
        if !password.is_empty() {
            re!(PUBKEY, r"^[A-Za-z0-9+/=@._: -]+$"); // aucun guillemet : la clé est insérée telle quelle dans le script
            // La clé que l'hôte utilisera ensuite : la sienne si elle est définie, sinon celle d'OpenOps.
            let key = if h.s("key_file").is_empty() { ssh_key() } else { public_key(&crate::sources::expand(h.s("key_file"))) };
            need!(!key.is_empty() && PUBKEY.is_match(&key), "Pas de clé SSH lisible à déposer sur l’hôte (clé de l’hôte, ou ~/.ssh/id_ed25519.pub d’OpenOps)");
            let script = format!(
                "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF '{key}' ~/.ssh/authorized_keys || echo '{key}' >> ~/.ssh/authorized_keys)"
            );
            let secrets = d.join("secrets.json");
            OpenOptions::new().write(true).create_new(true).mode(0o600).open(&secrets)?.write_all(json!({"ansible_password": password}).to_string().as_bytes())?;
            let (mut c, events) = ansible("key", "ansible.builtin.shell", &script)?;
            c.arg("-e").arg(format!("@{}", secrets.display()));
            let (s, i) = outcome((c, events));
            let _ = fs::remove_file(&secrets);
            if s != "ok" {
                break 'test (s, json!({"msg": format!("Dépôt de la clé d’OpenOps : {}", i["msg"].as_str().unwrap_or_default())}));
            }
            log("info", format!("Clé d’OpenOps autorisée sur {}", h.s("name")));
        }
        outcome(ansible("check", "ansible.builtin.setup", "gather_subset=!all")?)
    };
    let _ = fs::remove_dir_all(&d);
    let info = if info.is_object() { info } else { json!({}) };
    x("update hosts set check_status = ?, check_info = ?, checked_at = ? where id = ?", params![status, info.to_string(), now(), hid])?;
    let detail = info["os"].as_str().or(info["msg"].as_str()).unwrap_or_default();
    log(if status == "ok" { "info" } else { "warn" }, format!("Test de connexion {} : {status} {detail}", h.s("name")));
    let mut res = json!({"status": status});
    res.as_object_mut().unwrap().extend(info.as_object().cloned().unwrap_or_default());
    Ok(res)
}

// ---------- Environnement ----------

pub fn save_env(b: &Value) -> R {
    let (name, value) = (st(b.get("name")).trim().to_string(), st(b.get("value")));
    need!(ENV_NAME.is_match(&name), "Nom invalide : lettres, chiffres et souligné");
    need!(!value.is_empty(), "Valeur requise");
    x("insert into env (name, value) values (?, ?) on conflict (name) do update set value = excluded.value", params![name, value])?;
    log("info", format!("Variable d'environnement enregistrée : {name}")); // jamais la valeur
    Ok(json!({"ok": true}))
}

pub fn delete_env(name: &str) -> R {
    x("delete from env where name = ?", params![name])?;
    log("info", format!("Variable d'environnement supprimée : {name}"));
    Ok(json!({"ok": true}))
}
