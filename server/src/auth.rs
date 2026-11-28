//! Connexion avec un compte Linux (PAM via openops_pam.py) et sessions par cookie, gardées en mémoire.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use crate::{Bad, R, epoch, log, st};

pub const PAM_HELPER: &str = include_str!("openops_pam.py");
/// Socket du service root openops-auth (paquet) : seul à pouvoir vérifier le mot de passe d'un autre compte.
const SOCKET: &str = "/run/openops-auth.sock";
pub const COOKIE: &str = "openops_session";
const TTL: f64 = 7.0 * 86400.0;

// shortcut: sessions en mémoire, perdues au redémarrage du service (reconnexion), les stocker en base si ça gêne
static SESSIONS: LazyLock<Mutex<HashMap<String, (String, f64)>>> = LazyLock::new(Default::default);
static LOGIN: Mutex<()> = Mutex::new(()); // une vérification à la fois : freine les essais en rafale
re!(USER, r"^[a-z_][a-z0-9_.-]{0,31}\$?$");

pub fn new_session(user: &str) -> String {
    let mut b = [0u8; 32];
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).expect("/dev/urandom illisible");
    let token: String = b.iter().map(|x| format!("{x:02x}")).collect();
    SESSIONS.lock().unwrap().insert(token.clone(), (user.into(), epoch() + TTL));
    token
}

fn token(cookie: &str) -> Option<&str> {
    cookie.split(';').find_map(|kv| kv.trim().strip_prefix(COOKIE)?.strip_prefix('='))
}

/// Utilisateur de la session portée par l'en-tête Cookie, si elle est valide.
pub fn user(cookie: &str) -> Option<String> {
    let mut s = SESSIONS.lock().unwrap();
    let now = epoch();
    s.retain(|_, (_, exp)| *exp > now);
    s.get(token(cookie)?).map(|(u, _)| u.clone())
}

pub fn logout(cookie: &str) {
    if let Some(t) = token(cookie) {
        SESSIONS.lock().unwrap().remove(t);
    }
}

pub fn set_cookie(token: &str) -> String {
    format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}", TTL as u64)
}

fn check(user: &str, password: &str) -> R<bool> {
    let input = format!("{user}\0{password}");
    let mut out = String::new();
    if std::path::Path::new(SOCKET).exists() {
        let mut s = UnixStream::connect(SOCKET)?;
        s.set_read_timeout(Some(Duration::from_secs(30)))?;
        s.write_all(input.as_bytes())?;
        s.shutdown(std::net::Shutdown::Write)?;
        s.read_to_string(&mut out)?;
    } else {
        // Développement : le script tourne sous l'utilisateur du serveur (vérifie au moins son propre compte)
        let python = ["python3", "/usr/libexec/platform-python"].into_iter().find(|p| Command::new(p).arg("-V").output().is_ok());
        let mut child = Command::new(python.ok_or_else(|| Bad("python3 introuvable".into()))?)
            .args(["-I", "-c", PAM_HELPER])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        child.stdin.take().unwrap().write_all(input.as_bytes())?;
        child.stdout.take().unwrap().read_to_string(&mut out)?;
        child.wait()?;
    }
    Ok(out.trim() == "ok")
}

/// Vérifie le compte ; renvoie l'utilisateur et le jeton de session à poser en cookie.
pub fn login(b: &Value) -> R<(Value, String)> {
    let (user, password) = (st(b.get("user")).trim().to_string(), st(b.get("password")));
    need!(USER.is_match(&user), "Identifiant ou mot de passe incorrect");
    need!(!password.is_empty() && !password.contains('\0') && password.len() <= 1024, "Identifiant ou mot de passe incorrect");
    let _one = LOGIN.lock().unwrap_or_else(|e| e.into_inner());
    if !check(&user, &password)? {
        log("warn", format!("Connexion refusée pour {user}"));
        std::thread::sleep(Duration::from_secs(1));
        return Err(Bad("Identifiant ou mot de passe incorrect (compte root, sudo, wheel ou admin requis)".into()));
    }
    log("info", format!("Connexion de {user}"));
    Ok((json!({ "user": user }), new_session(&user)))
}
