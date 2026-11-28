#!/usr/bin/env python3
"""OpenOps : déploie les playbooks Ansible de tes sources (dossier local, GitHub, Forgejo). Stdlib : python3 server.py"""
import base64
import json
import os
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get('OPENOPS_DATA', ROOT / 'data'))
STATIC = ROOT / 'static'
PORT = int(os.environ.get('PORT', 8077))

SCHEMA = """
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
"""


class Bad(Exception):
    """Erreur montrée telle quelle à l'utilisateur (HTTP 400)."""


def need(cond, msg):
    if not cond:
        raise Bad(msg)


def now():
    return datetime.now().isoformat(timespec='seconds')


def db():
    con = sqlite3.connect(DATA / 'openops.db', timeout=10)
    con.row_factory = sqlite3.Row
    con.execute('pragma foreign_keys = on')
    return con


def q(sql, args=()):
    con = db()
    try:
        with con:
            return [dict(r) for r in con.execute(sql, args)]
    finally:
        con.close()


def x(sql, args=()):
    con = db()
    try:
        with con:
            return con.execute(sql, args).lastrowid
    finally:
        con.close()


def one(sql, args=()):
    rows = q(sql, args)
    return rows[0] if rows else None


def run_env():
    """Environnement d'ansible : celui du serveur, surchargé par les variables enregistrées dans OpenOps."""
    return {**os.environ, **{r['name']: r['value'] for r in q('select name, value from env')},
            'ANSIBLE_NOCOLOR': '1', 'ANSIBLE_FORCE_COLOR': '0', 'ANSIBLE_RETRY_FILES_ENABLED': '0',
            'PYTHONUNBUFFERED': '1'}


# ---------- Git ----------

def git(args, cwd=None, token=''):
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0',
           'GIT_SSH_COMMAND': 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new'}
    if token:
        # En-tête passé par l'environnement : le jeton n'apparaît ni dans argv ni dans .git/config.
        # Basic + jeton en mot de passe : accepté par GitHub comme par Forgejo.
        basic = base64.b64encode(f'x-access-token:{token}'.encode()).decode()
        env |= {'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'http.extraHeader',
                'GIT_CONFIG_VALUE_0': f'Authorization: Basic {basic}'}
    try:
        # credential.helper vide : sinon le trousseau macOS peut ouvrir une fenêtre et bloquer la requête
        r = subprocess.run(['git', '-c', 'credential.helper=', *args], cwd=cwd, env=env,
                           capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired:
        raise Bad('git : délai de 5 minutes dépassé')
    if r.returncode and re.search(r'could not read Username|Authentication failed|error: 40[134]|Permission denied \(publickey', r.stderr):
        raise Bad('Accès refusé : dépôt introuvable, ou privé sans jeton ou clé SSH valide')
    lines = r.stderr.strip().splitlines()
    need(r.returncode == 0, lines[-1] if lines else 'git a échoué')
    return r.stdout.strip()


# ---------- Lecture des projets ----------

SKIP_DIRS = {'roles', 'group_vars', 'host_vars', 'collections', 'molecule', 'tasks', 'handlers',
             'templates', 'files', 'vars', 'defaults', 'meta', 'node_modules'}
IS_PLAY = re.compile(r'(?m)^(?:-\s+|\s+)(?:hosts|(?:ansible\.builtin\.)?import_playbook)\s*:')
PLAY_NAME = re.compile(r'(?m)^-\s+name:\s*(.+?)\s*$')
TAGS = re.compile(r'(?m)^\s*tags:\s*(\[[^\]\n]*\]|[\w.-]+)\s*$')
ENV_LOOKUP = re.compile(r"""lookup\(\s*['"](?:ansible\.builtin\.)?env['"]\s*,\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]""")
LOCAL_FILE = re.compile(r'[-.]local\.ya?ml$')


def scan(root):
    """Chemins relatifs des playbooks : liste YAML de premier niveau avec hosts: ou import_playbook:."""
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith('.'))
        for f in sorted(files):
            if f.endswith(('.yml', '.yaml')):
                p = Path(dirpath, f)
                text = p.read_text(errors='ignore')
                if re.search(r'(?m)^- ', text) and IS_PLAY.search(text):
                    yield p.relative_to(root).as_posix()


def analyse(d, files):
    """(playbooks, tags, variables d'environnement) d'un projet, en JSON pour la base."""
    playbooks, tags, env = [], set(), set()
    for f in files:
        text = (d / f).read_text(errors='ignore')
        m = PLAY_NAME.search(text)
        playbooks.append({'file': f, 'title': m[1].strip('\'"') if m else ''})
        for m in TAGS.finditer(text):
            tags |= {t.strip(' \'"') for t in m[1].strip('[]').split(',') if t.strip(' \'"')}
    for p in d.rglob('*'):
        if p.suffix in ('.yml', '.yaml', '.j2') and '.git' not in p.parts and p.is_file():
            env |= set(ENV_LOOKUP.findall(p.read_text(errors='ignore')))
    return json.dumps(playbooks), json.dumps(sorted(tags - {'always', 'never'})), json.dumps(sorted(env))


def template_of(d):
    return next((p.read_text(errors='replace') for p in sorted((d / 'group_vars').glob('*.example'))), '')


def initial_vars(d):
    """Valeurs locales de départ : le 90-local.yml existant du projet, sinon son modèle .example."""
    local = sorted((d / 'group_vars').glob('all/*-local.yml'))
    return local[0].read_text(errors='replace') if local else template_of(d)


def parse_inventory(text):
    """Hôtes d'un inventory.ini : [groupe] puis « nom clé=valeur … »."""
    hosts, group = {}, ''
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line[0] in '#;':
            continue
        if line.startswith('['):
            group = line.strip('[]')
            continue
        if ':' in group:  # [x:vars] / [x:children]
            continue
        try:
            name, *pairs = shlex.split(line, comments=True)
        except ValueError:
            continue
        h = hosts.setdefault(name, {'name': name, 'address': name, 'port': 22, 'user': '', 'key_file': '', 'groups': [], 'vars': {}})
        if group and group not in ('all', 'ungrouped') and group not in h['groups']:
            h['groups'].append(group)
        for kv in pairs:
            k, _, v = kv.partition('=')
            if k == 'ansible_host':
                h['address'] = v
            elif k == 'ansible_port' and v.isdigit():
                h['port'] = int(v)
            elif k == 'ansible_user':
                h['user'] = v
            elif k == 'ansible_ssh_private_key_file':
                h['key_file'] = v
            elif k:
                h['vars'][k] = v
    return list(hosts.values())


# ---------- Sources ----------

def source_root(s):
    return Path(s['location']) if s['kind'] == 'local' else DATA / 'repos' / str(s['id'])


def get_source(sid):
    s = one('select * from sources where id = ?', (sid,))
    need(s, 'Source introuvable')
    return s


def sync_source(sid):
    s = get_source(sid)
    root = source_root(s)
    try:
        if s['kind'] == 'git':
            if (root / '.git').is_dir():
                git(['fetch', '--depth', '1', 'origin', s['branch'] or 'HEAD'], root, s['token'])
                git(['reset', '--hard', 'FETCH_HEAD'], root)
            else:
                shutil.rmtree(root, ignore_errors=True)
                branch = ['--branch', s['branch']] if s['branch'] else []
                git(['clone', '--depth', '1', *branch, '--', s['location'], str(root)], token=s['token'])
        need(root.is_dir(), f'Dossier introuvable : {root}')
        sha, dirty = None, 0
        if (root / '.git').exists():
            sha = git(['rev-parse', '--short', 'HEAD'], root)
            # --no-optional-locks : ne touche pas à l'index d'un dépôt que tu utilises en parallèle
            dirty = int(bool(git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'], root)))
    except Bad as e:
        x('update sources set error = ? where id = ?', (str(e), sid))
        raise
    found = {}
    for rel in scan(root):
        d, _, f = rel.rpartition('/')
        found.setdefault(d, []).append(f)
    for path, files in found.items():
        info = analyse(root / path, files)
        cur = one('select id from projects where source_id = ? and path = ?', (sid, path))
        if cur:
            x('update projects set playbooks = ?, tags = ?, env = ? where id = ?', (*info, cur['id']))
        else:
            x('insert into projects (source_id, path, playbooks, tags, env, vars) values (?, ?, ?, ?, ?, ?)',
              (sid, path, *info, initial_vars(root / path)))
    for p in q('select id, path from projects where source_id = ?', (sid,)):
        if p['path'] not in found:
            x('delete from projects where id = ?', (p['id'],))
    x('update sources set commit_sha = ?, dirty = ?, synced_at = ?, error = null where id = ?', (sha, dirty, now(), sid))
    return {'ok': True}


def add_source(b):
    name, kind, location, branch, token = (str(b.get(k) or '').strip() for k in ('name', 'kind', 'location', 'branch', 'token'))
    need(name, 'Nom requis')
    if kind == 'local':
        path = Path(location).expanduser()
        need(path.is_absolute() and path.is_dir(), 'Dossier introuvable : chemin absolu attendu')
        location, branch, token = str(path.resolve()), '', ''
    else:
        need(kind == 'git', 'Type de source inconnu')
        need(re.fullmatch(r'https://[^\s@]+', location) or re.fullmatch(r'(ssh://)?[\w.-]+@[\w.-]+[:/][\w./~-]+', location),
             'URL HTTPS (sans identifiants) ou SSH (git@hôte:chemin) attendue')
        need(not token or location.startswith('https://'), 'Le jeton ne sert qu’avec une URL HTTPS')
        need(not branch or re.fullmatch(r'[\w.][\w./-]*', branch), 'Branche invalide')
    sid = x('insert into sources (name, kind, location, branch, token) values (?, ?, ?, ?, ?)', (name, kind, location, branch, token))
    try:
        sync_source(sid)
    except Bad:
        delete_source(sid)  # première lecture ratée : rien n'est gardé, le formulaire conserve ses valeurs
        raise
    return {'id': sid}


def delete_source(sid):
    s = get_source(sid)
    x('delete from sources where id = ?', (sid,))
    if s['kind'] == 'git':  # jamais le dossier d'une source locale
        shutil.rmtree(DATA / 'repos' / str(sid), ignore_errors=True)
    return {'ok': True}


# ---------- Projets ----------

def project_row(pid):
    p = one('select p.*, s.kind, s.location, s.name source_name, s.commit_sha from projects p '
            'join sources s on s.id = p.source_id where p.id = ?', (pid,))
    need(p, 'Projet introuvable')
    p['root'] = source_root({'kind': p['kind'], 'location': p['location'], 'id': p['source_id']})
    return p


def project_detail(pid):
    p = project_row(pid)
    d = p['root'] / p['path']
    read = lambda f: (d / f).read_text(errors='replace') if (d / f).is_file() else ''
    defaults = [{'path': f.relative_to(d).as_posix(), 'text': f.read_text(errors='replace')}
                for f in sorted((d / 'group_vars').rglob('*.y*ml')) if not LOCAL_FILE.search(f.name)]
    return {'dir': str(d), 'readme': read('README.md'), 'defaults': defaults, 'template': template_of(d),
            'requirements': (d / 'requirements.yml').is_file(), 'inventory': parse_inventory(read('inventory.ini'))}


def save_vars(pid, b):
    project_row(pid)
    x('update projects set vars = ? where id = ?', (str(b.get('vars') or ''), pid))
    return {'ok': True}


def import_hosts(pid):
    p = project_row(pid)
    path = p['root'] / p['path'] / 'inventory.ini'
    found = parse_inventory(path.read_text(errors='replace') if path.is_file() else '')
    need(found, 'Aucun hôte dans inventory.ini')
    existing = {h['name'] for h in q('select name from hosts')}
    created, skipped = [], []
    for h in found:
        if h['name'] in existing:
            skipped.append(h['name'])
            continue
        save_host({**h, 'groups': ','.join(h['groups']),
                   'vars': '\n'.join(f'{k}: {json.dumps(v)}' for k, v in h['vars'].items())})
        created.append(h['name'])
    return {'created': created, 'skipped': skipped}


# ---------- Hôtes ----------

HOST_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,62}')
GROUP = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')


def save_host(b):
    name, address, user, key_file = (str(b.get(k) or '').strip() for k in ('name', 'address', 'user', 'key_file'))
    groups = [g.strip() for g in str(b.get('groups') or '').split(',') if g.strip()]
    port = int(b.get('port') or 22)
    need(HOST_NAME.fullmatch(name), 'Nom invalide : lettres, chiffres, point, tiret ou souligné')
    need(address and not re.search(r'\s', address), 'Adresse requise, sans espace')
    need(not user or re.fullmatch(r'[\w.@-]+', user), 'Utilisateur invalide')
    need(not re.search(r'[\x00-\x1f]', key_file), 'Chemin de clé invalide')
    need(0 < port < 65536, 'Port invalide')
    need(all(GROUP.fullmatch(g) and g not in ('all', 'ungrouped') for g in groups),
         'Groupe invalide : lettres, chiffres et souligné, ni « all » ni « ungrouped »')
    row = (name, address, port, user, key_file, ','.join(groups), str(b.get('vars') or ''), str(b.get('notes') or ''))
    if b.get('id'):
        x('update hosts set name = ?, address = ?, port = ?, user = ?, key_file = ?, groups = ?, vars = ?, notes = ? where id = ?',
          (*row, int(b['id'])))
        return {'id': int(b['id'])}
    return {'id': x('insert into hosts (name, address, port, user, key_file, groups, vars, notes) values (?, ?, ?, ?, ?, ?, ?, ?)', row)}


def delete_host(hid):
    x('delete from hosts where id = ?', (hid,))
    return {'ok': True}


def write_inventory(d, hosts):
    """Inventaire JSON + host_vars/ à côté. Pas d'ansible_user : les playbooks choisissent leur utilisateur."""
    (d / 'host_vars').mkdir(parents=True, exist_ok=True)
    inv = {'all': {'hosts': {}, 'children': {}}}
    for h in hosts:
        hv = {'ansible_host': h['address'], 'ansible_port': h['port']}
        if h['key_file']:
            hv['ansible_ssh_private_key_file'] = h['key_file']
        inv['all']['hosts'][h['name']] = hv
        for g in filter(None, h['groups'].split(',')):
            inv['all']['children'].setdefault(g, {'hosts': {}})['hosts'][h['name']] = None
        if h['vars'].strip():
            (d / 'host_vars' / f"{h['name']}.yml").write_text(h['vars'])  # YAML brut, lu par Ansible
    (d / 'inventory.json').write_text(json.dumps(inv, indent=2))
    return d / 'inventory.json'


def test_host(hid):
    h = one('select * from hosts where id = ?', (hid,))
    need(h, 'Hôte introuvable')
    d = DATA / 'checks' / str(hid)
    shutil.rmtree(d, ignore_errors=True)
    inv = write_inventory(d, [h])
    # forme « --opt=valeur » : une valeur qui commence par « -o » serait lue comme une option
    cmd = ['ansible', 'all', '-i', str(inv), '-m', 'ansible.builtin.setup', '-a', 'gather_subset=!all',
           '--ssh-common-args=-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10']
    if h['user']:
        cmd += ['-u', h['user']]
    env = run_env() | {'ANSIBLE_LOAD_CALLBACK_PLUGINS': '1', 'ANSIBLE_STDOUT_CALLBACK': 'json'}
    r, status, info = None, 'failed', {}
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL, env=env)
        res = json.loads(r.stdout)['plays'][0]['tasks'][0]['hosts'][h['name']]
        if res.get('unreachable'):
            status, info = 'unreachable', {'msg': res.get('msg', '')}
        elif res.get('failed'):
            info = {'msg': res.get('msg', '')}
        else:
            f = res['ansible_facts']
            status = 'ok'
            info = {'os': f"{f.get('ansible_distribution', '')} {f.get('ansible_distribution_version', '')}".strip(),
                    'hostname': f.get('ansible_hostname', ''), 'kernel': f.get('ansible_kernel', ''),
                    'arch': f.get('ansible_architecture', '')}
    except subprocess.TimeoutExpired:
        info = {'msg': 'Délai de 2 minutes dépassé'}
    except (ValueError, KeyError, IndexError, TypeError):
        info = {'msg': (r.stderr.strip().splitlines() or ['Réponse illisible d’ansible'])[-1]}
    finally:
        shutil.rmtree(d, ignore_errors=True)
    x('update hosts set check_status = ?, check_info = ?, checked_at = ? where id = ?', (status, json.dumps(info), now(), hid))
    return {'status': status, **info}


# ---------- Environnement ----------

ENV_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')


def save_env(b):
    name, value = str(b.get('name') or '').strip(), str(b.get('value') or '')
    need(ENV_NAME.fullmatch(name), 'Nom invalide : lettres, chiffres et souligné')
    need(value, 'Valeur requise')
    x('insert into env (name, value) values (?, ?) on conflict (name) do update set value = excluded.value', (name, value))
    return {'ok': True}


def delete_env(name):
    x('delete from env where name = ?', (name,))
    return {'ok': True}


# ---------- Exécutions ----------

RECAP = re.compile(r'(?m)^(\S+)\s+:\s+ok=\d+\s+changed=\d+\s+unreachable=(\d+)\s+failed=(\d+)')
TAG = re.compile(r'[\w.-]+')
COPY_IGNORE = shutil.ignore_patterns('.git', '*-local.yml', '*.local.yml', 'inventory.ini', '.DS_Store')
PROCS, CANCELLED = {}, set()


def recap(log):
    return {m[1]: 'unreachable' if int(m[2]) else 'failed' if int(m[3]) else 'ok' for m in RECAP.finditer(log)}


def start_run(b):
    p = project_row(int(b.get('project_id') or 0))
    pb = str(b.get('playbook') or '')
    need(pb in [x['file'] for x in json.loads(p['playbooks'])], 'Choisis un playbook du projet')
    ids = {int(i) for i in b.get('host_ids') or []}
    hosts = q('select * from hosts order by name')
    chosen = [h for h in hosts if h['id'] in ids]
    need(chosen and len(chosen) == len(ids), 'Choisis au moins un hôte')
    tags = list(dict.fromkeys(str(t).strip() for t in b.get('tags') or [] if str(t).strip()))
    need(all(TAG.fullmatch(t) for t in tags), 'Tag invalide')
    verbosity = int(b.get('verbosity') or 0)
    need(0 <= verbosity <= 4, 'Verbosité invalide')
    local_vars = str(b.get('vars') or '')
    # Mots de passe du premier lancement (--ask-pass / --ask-become-pass) : jamais en base.
    secrets = {k: str(b[f]) for k, f in (('ansible_password', 'ssh_password'), ('ansible_become_password', 'become_password')) if b.get(f)}
    opts = {'tags': tags, 'check': bool(b.get('check')), 'diff': bool(b.get('diff')), 'galaxy': bool(b.get('galaxy')),
            'verbosity': verbosity, 'passwords': bool(secrets)}

    x('update projects set vars = ? where id = ?', (local_vars, p['id']))
    rid = x('insert into runs (project_id, project, source, playbook, commit_sha, options, vars, status, started_at) '
            'values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (p['id'], p['path'] or p['source_name'], p['source_name'], pb, p['commit_sha'], json.dumps(opts), local_vars, 'running', now()))
    for h in chosen:
        x('insert into run_hosts (run_id, host_id, name, status) values (?, ?, ?, ?)', (rid, h['id'], h['name'], 'running'))

    d = DATA / 'runs' / str(rid)
    d.mkdir(parents=True)
    # Inventaire complet (groupes, hostvars des autres hôtes) + --limit sur la sélection.
    cmd = ['ansible-playbook', '-i', str(write_inventory(d, hosts)), '--limit', ','.join(h['name'] for h in chosen)]
    if secrets:
        with os.fdopen(os.open(d / 'secrets.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
            json.dump(secrets, f)
        cmd += ['-e', f"@{d / 'secrets.json'}"]
    if tags:
        cmd += ['--tags', ','.join(tags)]
    cmd += ['--check'] * opts['check'] + ['--diff'] * opts['diff'] + (['-' + 'v' * verbosity] if verbosity else [])
    work = d / 'src' / p['path']
    cmd.append(str(work / pb))
    steps = ([['ansible-galaxy', 'install', '-r', 'requirements.yml']] if opts['galaxy'] else []) + [cmd]
    threading.Thread(target=execute, args=(rid, p['root'], work, local_vars, steps), daemon=True).start()
    return {'id': rid}


def execute(rid, src, work, local_vars, steps):
    """Copie la source (jamais modifiée), y écrit les variables locales, lance les étapes, nettoie."""
    d = DATA / 'runs' / str(rid)
    code = -1
    with open(d / 'log.txt', 'w', encoding='utf-8') as log:
        try:
            log.write(f'# Copie de travail de {src}\n')
            log.flush()
            shutil.copytree(src, d / 'src', ignore=COPY_IGNORE, symlinks=True)
            if local_vars.strip():
                (work / 'group_vars' / 'all').mkdir(parents=True, exist_ok=True)
                (work / 'group_vars' / 'all' / '90-local.yml').write_text(local_vars)
                log.write('# Variables locales écrites dans group_vars/all/90-local.yml\n')
            for cmd in steps:
                if rid in CANCELLED:
                    break
                log.write(f'\n$ {shlex.join(cmd)}\n\n')
                log.flush()
                proc = subprocess.Popen(cmd, cwd=work, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                        env=run_env(), start_new_session=True)
                PROCS[rid] = proc
                code = proc.wait()
                if code:
                    break
        except Exception as e:  # copie ou lancement raté : visible dans le journal plutôt que perdu
            log.write(f'\nErreur OpenOps : {e}\n')
            code = -1
        finally:
            PROCS.pop(rid, None)
            (d / 'secrets.json').unlink(missing_ok=True)
            shutil.rmtree(d / 'src', ignore_errors=True)
    cancelled = rid in CANCELLED
    CANCELLED.discard(rid)
    per_host = recap((d / 'log.txt').read_text(errors='replace'))
    fallback = 'cancelled' if cancelled else 'skipped' if code == 0 else 'failed'
    for t in q('select name from run_hosts where run_id = ?', (rid,)):
        x('update run_hosts set status = ? where run_id = ? and name = ?', (per_host.get(t['name'], fallback), rid, t['name']))
    x('update runs set status = ?, ended_at = ? where id = ?',
      ('cancelled' if cancelled else 'ok' if code == 0 else 'failed', now(), rid))


def cancel_run(rid):
    run = one('select status from runs where id = ?', (rid,))
    need(run and run['status'] == 'running', 'Cette exécution n’est pas en cours')
    CANCELLED.add(rid)
    proc = PROCS.get(rid)
    if proc:
        try:
            os.killpg(proc.pid, signal.SIGTERM)  # tout le groupe : ansible et ses connexions ssh
        except ProcessLookupError:
            pass
    return {'ok': True}


def run_detail(rid):
    r = one('select * from runs where id = ?', (rid,))
    need(r, 'Exécution introuvable')
    r['options'] = json.loads(r['options'])
    r['targets'] = q('select * from run_hosts where run_id = ? order by name', (rid,))
    return r


def run_log(rid, offset):
    run = one('select status from runs where id = ?', (rid,))  # lu avant le fichier : si fini, le journal est complet
    need(run, 'Exécution introuvable')
    need(offset >= 0, 'Offset invalide')
    path, data = DATA / 'runs' / str(rid) / 'log.txt', b''
    if path.exists():
        with open(path, 'rb') as f:
            f.seek(offset)
            data = f.read()
    if run['status'] == 'running':
        data = data[:data.rfind(b'\n') + 1]  # lignes entières seulement : jamais un caractère UTF-8 coupé
    return {'status': run['status'], 'text': data.decode('utf-8', 'replace'), 'offset': offset + len(data)}


def state():
    # shortcut: 300 dernières exécutions seulement, paginer si l'historique devient long
    runs = q('select id, project_id, project, source, playbook, commit_sha, options, status, started_at, ended_at '
             'from runs order by id desc limit 300')
    targets = {}
    for t in q('select * from run_hosts where run_id >= ? order by name', (runs[-1]['id'] if runs else 0,)):
        targets.setdefault(t['run_id'], []).append(t)
    for r in runs:
        r['options'], r['targets'] = json.loads(r['options']), targets.get(r['id'], [])
    projects = q('select id, source_id, path, playbooks, tags, env, vars from projects order by path')
    for p in projects:
        for k in ('playbooks', 'tags', 'env'):
            p[k] = json.loads(p[k])
    hosts = q('select * from hosts order by name')
    for h in hosts:
        h['check_info'] = json.loads(h['check_info'] or '{}')
    used = {n for p in projects for n in p['env']}
    return {
        'sources': q("select id, name, kind, location, branch, commit_sha, dirty, synced_at, error, token != '' has_token "
                     'from sources order by name'),
        'projects': projects, 'hosts': hosts, 'runs': runs,
        'run_count': one('select count(*) n from runs')['n'],
        'env': [r['name'] for r in q('select name from env order by name')],  # valeurs jamais envoyées au navigateur
        'shell_env': sorted(n for n in used if os.environ.get(n)),
    }


# ---------- HTTP ----------

ROUTES = [
    ('GET', r'/api/state', lambda a, b, qs: state()),
    ('GET', r'/api/projects/(\d+)', lambda a, b, qs: project_detail(int(a[0]))),
    ('POST', r'/api/projects/(\d+)/vars', lambda a, b, qs: save_vars(int(a[0]), b)),
    ('POST', r'/api/projects/(\d+)/import', lambda a, b, qs: import_hosts(int(a[0]))),
    ('POST', r'/api/sources', lambda a, b, qs: add_source(b)),
    ('POST', r'/api/sources/(\d+)/sync', lambda a, b, qs: sync_source(int(a[0]))),
    ('DELETE', r'/api/sources/(\d+)', lambda a, b, qs: delete_source(int(a[0]))),
    ('POST', r'/api/hosts', lambda a, b, qs: save_host(b)),
    ('POST', r'/api/hosts/(\d+)/test', lambda a, b, qs: test_host(int(a[0]))),
    ('DELETE', r'/api/hosts/(\d+)', lambda a, b, qs: delete_host(int(a[0]))),
    ('POST', r'/api/env', lambda a, b, qs: save_env(b)),
    ('DELETE', r'/api/env/([A-Za-z_][A-Za-z0-9_]*)', lambda a, b, qs: delete_env(a[0])),
    ('POST', r'/api/runs', lambda a, b, qs: start_run(b)),
    ('GET', r'/api/runs/(\d+)', lambda a, b, qs: run_detail(int(a[0]))),
    ('GET', r'/api/runs/(\d+)/log', lambda a, b, qs: run_log(int(a[0]), int(qs.get('offset', ['0'])[0]))),
    ('POST', r'/api/runs/(\d+)/cancel', lambda a, b, qs: cancel_run(int(a[0]))),
]
FILES = {'/': 'index.html', '/app.js': 'app.js', '/app.css': 'app.css', '/logo.svg': 'logo.svg'}
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml'}
# shortcut: écoute sur 127.0.0.1 sans authentification, ajouter un login avant toute exposition réseau
ALLOWED_HOSTS = {'127.0.0.1', 'localhost'}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, ctype='application/json; charset=utf-8'):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def route(self, method):
        # Host vérifié contre le DNS rebinding ; écritures en JSON seulement contre les POST cross-site.
        if self.headers.get('Host', '').rsplit(':', 1)[0] not in ALLOWED_HOSTS:
            return self.reply(403, {'error': 'Hôte non autorisé'})
        path, _, query = self.path.partition('?')
        if method == 'GET' and path in FILES:
            f = STATIC / FILES[path]
            return self.reply(200, f.read_bytes(), TYPES[f.suffix])
        if method != 'GET' and self.headers.get_content_type() != 'application/json':
            return self.reply(415, {'error': 'JSON attendu'})
        for m, pattern, fn in ROUTES:
            match = re.fullmatch(pattern, path)
            if m == method and match:
                try:
                    length = int(self.headers.get('Content-Length') or 0)
                    body = json.loads(self.rfile.read(length) or b'{}') if method != 'GET' else {}
                    need(isinstance(body, dict), 'Objet JSON attendu')
                    return self.reply(200, fn(match.groups(), body, parse_qs(query)))
                except sqlite3.IntegrityError:
                    return self.reply(400, {'error': 'Ce nom existe déjà'})
                except (Bad, ValueError, TypeError) as e:
                    return self.reply(400, {'error': str(e)})
        self.reply(404, {'error': 'Introuvable'})

    def do_GET(self):
        self.route('GET')

    def do_POST(self):
        self.route('POST')

    def do_DELETE(self):
        self.route('DELETE')


def init():
    for d in (DATA / 'repos', DATA / 'runs', DATA / 'checks'):
        d.mkdir(parents=True, exist_ok=True)
    DATA.chmod(0o700)  # jetons, secrets et variables stockés en clair
    con = db()
    con.executescript(SCHEMA)
    con.close()
    # Serveur arrêté en plein run : on ne laisse ni statut « en cours » ni copie contenant des secrets.
    x("update run_hosts set status = 'interrupted' where status = 'running'")
    x("update runs set status = 'interrupted', ended_at = ? where status = 'running'", (now(),))
    for d in (DATA / 'runs').iterdir():
        (d / 'secrets.json').unlink(missing_ok=True)
        shutil.rmtree(d / 'src', ignore_errors=True)


def main():
    init()
    for s in q("select id from sources where kind = 'local'"):
        try:
            sync_source(s['id'])  # relit les dossiers locaux : tes modifications sont prises en compte au démarrage
        except Bad:
            pass
    if not shutil.which('ansible-playbook'):
        print('Attention : ansible-playbook introuvable dans le PATH')
    print(f'OpenOps → http://127.0.0.1:{PORT}')
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()


if __name__ == '__main__':
    main()
