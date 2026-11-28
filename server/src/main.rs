//! OpenOps : déploie les playbooks Ansible de tes sources (dossier local, GitHub, Forgejo) et suit chaque hôte.
//! Un binaire : API JSON + interface React embarquée. Écoute sur 127.0.0.1 uniquement.

/// Erreur montrée telle quelle à l'utilisateur (HTTP 400).
macro_rules! need {
    ($c:expr, $($m:tt)+) => {
        if !$c {
            return Err($crate::Bad(format!($($m)+)));
        }
    };
}

/// Regex compilée une fois, au premier usage.
macro_rules! re {
    ($vis:vis $name:ident, $pat:expr) => {
        $vis static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($pat).unwrap());
    };
}

mod db;
mod hosts;
mod runs;
mod sources;
#[cfg(test)]
mod tests;

use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{LazyLock, RwLock, mpsc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{fs, thread};

use rusqlite::params;
use serde_json::{Value, json};

pub use db::{Get, Row, one, q, x};

#[derive(Debug)]
pub struct Bad(pub String);
pub type R<T = Value> = Result<T, Bad>;

impl From<std::io::Error> for Bad {
    fn from(e: std::io::Error) -> Self {
        Bad(e.to_string())
    }
}

impl From<serde_json::Error> for Bad {
    fn from(e: serde_json::Error) -> Self {
        Bad(format!("JSON invalide : {e}"))
    }
}

pub static DATA: LazyLock<RwLock<PathBuf>> =
    LazyLock::new(|| RwLock::new(std::env::var_os("OPENOPS_DATA").map_or_else(|| "data".into(), PathBuf::from)));

pub fn data() -> PathBuf {
    DATA.read().unwrap().clone()
}

// ---------- Petits outils ----------

/// Valeur JSON vue comme texte (« str(v or '') » côté Python).
pub fn st(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// Entier venu du JSON ; vide, nul ou 0 donne `default` (« int(v or default) »).
pub fn int(v: Option<&Value>, default: i64) -> R<i64> {
    let n = match v {
        None | Some(Value::Null | Value::Bool(false)) => Some(0),
        Some(Value::Number(n)) => n.as_f64().map(|f| f as i64),
        Some(Value::String(s)) if s.trim().is_empty() => Some(0),
        Some(Value::String(s)) => s.trim().parse().ok(),
        _ => None,
    };
    let n = n.ok_or_else(|| Bad("Nombre invalide".into()))?;
    Ok(if n == 0 { default } else { n })
}

pub fn lossy(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

pub fn epoch() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64()
}

/// Date ISO 8601 en UTC (« 2026-11-28T14:55:00Z ») : le navigateur l'affiche dans son fuseau.
pub fn now() -> String {
    iso(epoch() as i64)
}

pub fn iso(secs: i64) -> String {
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // civil_from_days (Howard Hinnant) : pas de dépendance pour une date
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Journal du serveur : stderr (journald sous systemd) + table activity, lue par la page Activité.
pub fn log(level: &str, msg: impl AsRef<str>) {
    let msg = msg.as_ref();
    eprintln!("{} {level:<5} {msg}", now());
    let _ = x("insert into activity (at, level, msg) values (?, ?, ?)", params![now(), level, msg]);
}

/// Lance une commande avec délai : au-delà, tout son groupe de processus (ssh compris) est tué.
pub fn run(mut c: Command, secs: u64, timeout_msg: &str) -> R<Output> {
    let prog = c.get_program().to_string_lossy().into_owned();
    let child = c
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| Bad(format!("{prog} introuvable ou impossible à lancer : {e}")))?;
    let pid = child.id() as i32;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || tx.send(child.wait_with_output()));
    match rx.recv_timeout(Duration::from_secs(secs)) {
        Ok(out) => Ok(out?),
        Err(_) => {
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            Err(Bad(timeout_msg.into()))
        }
    }
}

// ---------- HTTP ----------

#[derive(rust_embed::Embed)]
#[folder = "../web/dist"]
#[allow_missing = true]
struct Web;

// shortcut: écoute sur 127.0.0.1 sans authentification, ajouter un login avant toute exposition réseau
const ALLOWED_HOSTS: [&str; 2] = ["127.0.0.1", "localhost"];
type Reply = (u16, Vec<u8>, &'static str);

fn api(method: &str, path: &str, query: &str, b: &Value) -> Option<R> {
    let seg: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let n = |s: &str| s.parse::<i64>().ok();
    let qint = |k: &str| -> R<i64> {
        let v = query.split('&').find_map(|kv| kv.strip_prefix(k)?.strip_prefix('=')).unwrap_or("0");
        v.parse().map_err(|_| Bad("Offset invalide".into()))
    };
    Some(match (method, seg.as_slice()) {
        ("GET", ["api", "state"]) => runs::state(),
        ("GET", ["api", "activity"]) => runs::activity(),
        ("GET", ["api", "projects", p]) => sources::project_detail(n(p)?),
        ("POST", ["api", "projects", p, "vars"]) => sources::save_vars(n(p)?, b),
        ("POST", ["api", "projects", p, "import"]) => sources::import_hosts(n(p)?),
        ("POST", ["api", "sources"]) => sources::add_source(b),
        ("POST", ["api", "sources", s, "sync"]) => sources::sync_source(n(s)?),
        ("DELETE", ["api", "sources", s]) => sources::delete_source(n(s)?),
        ("POST", ["api", "hosts"]) => hosts::save_host(b),
        ("POST", ["api", "hosts", h, "test"]) => hosts::test_host(n(h)?),
        ("DELETE", ["api", "hosts", h]) => hosts::delete_host(n(h)?),
        ("POST", ["api", "env"]) => hosts::save_env(b),
        ("DELETE", ["api", "env", name]) if hosts::ENV_NAME.is_match(name) => hosts::delete_env(name),
        ("POST", ["api", "runs"]) => runs::start_run(b),
        ("GET", ["api", "runs", r]) => runs::run_detail(n(r)?),
        ("GET", ["api", "runs", r, "live"]) => {
            let r = n(r)?;
            qint("log").and_then(|l| qint("events").and_then(|e| runs::run_live(r, l, e)))
        }
        ("POST", ["api", "runs", r, "cancel"]) => runs::cancel_run(n(r)?),
        _ => return None,
    })
}

fn static_file(path: &str) -> Reply {
    let name = if path == "/" { "index.html" } else { path.trim_start_matches('/') };
    let Some(f) = Web::get(name) else {
        return match name {
            "index.html" => (200, b"Interface non compilee : cd web && npm ci && npm run build".to_vec(), "text/plain; charset=utf-8"),
            _ => (404, br#"{"error":"Introuvable"}"#.to_vec(), "application/json; charset=utf-8"),
        };
    };
    let ctype = match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    (200, f.data.into_owned(), ctype)
}

/// Toute la logique HTTP, sans socket : testable directement.
pub fn respond(method: &str, url: &str, host: &str, ctype: &str, body: &[u8]) -> Reply {
    let err = |code, msg: &str| (code, json!({ "error": msg }).to_string().into_bytes(), "application/json; charset=utf-8");
    // Host vérifié contre le DNS rebinding ; écritures en JSON seulement contre les POST cross-site.
    let hostname = host.rsplit_once(':').map_or(host, |h| h.0);
    if !ALLOWED_HOSTS.contains(&hostname) {
        return err(403, "Hôte non autorisé");
    }
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    if method == "GET" && !path.starts_with("/api/") {
        return static_file(path);
    }
    if method != "GET" && !ctype.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json") {
        return err(415, "JSON attendu");
    }
    let b = if method == "GET" || body.is_empty() { Ok(json!({})) } else { serde_json::from_slice::<Value>(body) };
    let result = match b {
        Ok(b) if b.is_object() => match api(method, path, query, &b) {
            Some(r) => r,
            None => return err(404, "Introuvable"),
        },
        Ok(_) => Err(Bad("Objet JSON attendu".into())),
        Err(e) => Err(e.into()),
    };
    match result {
        Ok(v) => (200, v.to_string().into_bytes(), "application/json; charset=utf-8"),
        Err(Bad(msg)) => {
            log("warn", format!("{method} {path} : {msg}"));
            err(400, &msg)
        }
    }
}

fn handle(mut req: tiny_http::Request) {
    let header = |name: &'static str| req.headers().iter().find(|h| h.field.equiv(name)).map_or(String::new(), |h| h.value.to_string());
    let (host, ctype) = (header("Host"), header("Content-Type"));
    let mut body = Vec::new();
    let _ = req.as_reader().take(10 << 20).read_to_end(&mut body);
    let (code, data, ctype) = respond(req.method().as_str(), req.url(), &host, &ctype, &body);
    // Fichiers de Vite nommés par leur empreinte : cache permanent ; le reste jamais.
    let cache = if req.url().starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-store" };
    let h = |k: &str, v: &str| tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap();
    let resp = tiny_http::Response::from_data(data)
        .with_status_code(code)
        .with_header(h("Content-Type", ctype))
        .with_header(h("Cache-Control", cache));
    let _ = req.respond(resp);
}

pub fn init() -> R<()> {
    let d = data();
    for sub in ["repos", "runs", "checks"] {
        fs::create_dir_all(d.join(sub))?;
    }
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&d, fs::Permissions::from_mode(0o700))?; // jetons, secrets et variables stockés en clair
    db::db()?.execute_batch(db::SCHEMA)?;
    // Serveur arrêté en plein run : on ne laisse ni statut « en cours » ni copie contenant des secrets.
    x("update run_hosts set status = 'interrupted' where status = 'running'", params![])?;
    x("update runs set status = 'interrupted', ended_at = ? where status = 'running'", params![now()])?;
    x("delete from activity where id <= (select max(id) - 5000 from activity)", params![])?;
    for e in fs::read_dir(d.join("runs"))?.flatten() {
        let _ = fs::remove_file(e.path().join("secrets.json"));
        let _ = fs::remove_dir_all(e.path().join("src"));
    }
    Ok(())
}

fn main() {
    if std::env::args().any(|a| a == "--version") {
        return println!("openops {}", env!("CARGO_PKG_VERSION"));
    }
    if let Err(Bad(e)) = init() {
        eprintln!("OpenOps : impossible d'initialiser {} : {e}", data().display());
        std::process::exit(1);
    }
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8077);
    let server = match tiny_http::Server::http(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("OpenOps : port {port} indisponible : {e}");
            std::process::exit(1);
        }
    };
    let data_dir = fs::canonicalize(data()).unwrap_or_else(|_| data());
    log("info", format!("OpenOps {} démarré → http://127.0.0.1:{port} (données : {})", env!("CARGO_PKG_VERSION"), data_dir.display()));
    match hosts::ansible_version() {
        Some(v) => log("info", format!("Ansible détecté : {v}")),
        None => log("error", "ansible-playbook introuvable dans le PATH : installe ansible-core"),
    }
    for s in q("select id from sources where kind = 'local'", params![]).unwrap_or_default() {
        let _ = sources::sync_source(s.i("id")); // relit les dossiers locaux : tes modifications sont prises en compte au démarrage
    }
    for req in server.incoming_requests() {
        thread::spawn(move || handle(req));
    }
}
