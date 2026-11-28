//! SQLite : une connexion par appel (comme le serveur Python d'origine), lignes rendues en objets JSON.
use std::time::Duration;

use rusqlite::{Connection, Params, types::ValueRef};
use serde_json::{Map, Value};

use crate::{Bad, R, data};

pub type Row = Map<String, Value>;

/// Même schéma que la version Python : une base existante reste lisible telle quelle.
pub const SCHEMA: &str = "
create table if not exists sources (
  id integer primary key autoincrement, name text not null, kind text not null, location text not null,
  branch text not null default '', token text not null default '', commit_sha text, dirty integer not null default 0,
  synced_at text, error text);
create table if not exists projects (
  id integer primary key autoincrement, source_id integer not null references sources on delete cascade,
  path text not null, playbooks text not null default '[]', tags text not null default '[]',
  env text not null default '[]', vars text not null default '', unique (source_id, path));
create table if not exists hosts (
  id integer primary key autoincrement, name text not null unique, address text not null,
  port integer not null default 22, user text not null default '', key_file text not null default '',
  groups text not null default '', vars text not null default '', notes text not null default '',
  check_status text, check_info text, checked_at text);
create table if not exists env (name text primary key, value text not null);
create table if not exists runs (
  id integer primary key autoincrement, project_id integer references projects on delete set null,
  project text not null, source text not null, playbook text not null, commit_sha text,
  options text not null default '{}', vars text not null default '', status text not null,
  started_at text not null, ended_at text);
create table if not exists run_hosts (
  run_id integer not null references runs on delete cascade, host_id integer not null,
  name text not null, status text not null);
create table if not exists activity (
  id integer primary key autoincrement, at text not null, level text not null, msg text not null);
";

pub fn db() -> R<Connection> {
    let con = Connection::open(data().join("openops.db"))?;
    con.busy_timeout(Duration::from_secs(10))?;
    con.execute_batch("pragma foreign_keys = on")?;
    Ok(con)
}

pub fn q<P: Params>(sql: &str, args: P) -> R<Vec<Row>> {
    let con = db()?;
    let mut st = con.prepare(sql)?;
    let names: Vec<String> = st.column_names().into_iter().map(String::from).collect();
    let rows = st.query_map(args, |r| {
        let mut m = Row::new();
        for (i, n) in names.iter().enumerate() {
            let v = match r.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(v) => v.into(),
                ValueRef::Real(v) => v.into(),
                ValueRef::Text(t) | ValueRef::Blob(t) => String::from_utf8_lossy(t).into(),
            };
            m.insert(n.clone(), v);
        }
        Ok(m)
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn x<P: Params>(sql: &str, args: P) -> R<i64> {
    let con = db()?;
    con.execute(sql, args)?;
    Ok(con.last_insert_rowid())
}

pub fn one<P: Params>(sql: &str, args: P) -> R<Option<Row>> {
    Ok(q(sql, args)?.into_iter().next())
}

/// Champ texte ou entier d'une ligne, vide/0 s'il manque.
pub trait Get {
    fn s(&self, k: &str) -> &str;
    fn i(&self, k: &str) -> i64;
}

impl Get for Row {
    fn s(&self, k: &str) -> &str {
        self.get(k).and_then(Value::as_str).unwrap_or("")
    }
    fn i(&self, k: &str) -> i64 {
        self.get(k).and_then(Value::as_i64).unwrap_or(0)
    }
}

impl From<rusqlite::Error> for Bad {
    fn from(e: rusqlite::Error) -> Self {
        match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::ConstraintViolation) => Bad("Ce nom existe déjà".into()),
            _ => Bad(format!("Base de données : {e}")),
        }
    }
}
