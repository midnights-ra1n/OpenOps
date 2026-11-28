'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const fmt = s => s ? new Date(s).toLocaleString('fr-FR', {dateStyle: 'short', timeStyle: 'short'}) : '—';
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
const dur = (a, b) => {
  if (!a) return '—';
  const s = Math.max(0, Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
};

const RUN_ST = {
  ok: ['Réussi', 'ok'], failed: ['Échec', 'err'], unreachable: ['Injoignable', 'err'], running: ['En cours', 'run'],
  cancelled: ['Annulé', 'off'], interrupted: ['Interrompu', 'warn'], skipped: ['Ignoré', 'off'],
};
const CONN_ST = {ok: ['Joignable', 'ok'], unreachable: ['Injoignable', 'err'], failed: ['Erreur', 'err']};
const ENV_ST = {set: ['Définie', 'ok'], shell: ['Héritée du shell', 'info'], missing: ['Manquante', 'warn']};
const status = (s, map = RUN_ST) => `<span class="st ${map[s]?.[1] || 'off'}">${map[s]?.[0] || esc(s)}</span>`;

let S = {sources: [], projects: [], hosts: [], runs: [], run_count: 0, env: [], shell_env: []};
let PAGE = {};               // données de la vue affichée (modèle de variables du projet)
let filt = {q: '', fs: ''};  // filtres conservés pendant les rafraîchissements
let timer;

async function api(url, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(url, method === 'GET' ? {} : {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

async function load(draw = true) {
  S = await api('/api/state');
  $('#running-count').textContent = S.runs.filter(r => r.status === 'running').length || '';
  if (draw) await render();
}

function toast(msg, err = false) {
  const t = $('.toast');
  t.textContent = msg;
  t.className = `toast show${err ? ' err' : ''}`;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => t.classList.remove('show'), err ? 7000 : 4000);
}

// ---------- Morceaux communs ----------

const header = (eyebrow, title, sub = '', actions = '') =>
  `<header class="ph"><div class="ph-t">${eyebrow ? `<p class="eyebrow">${eyebrow}</p>` : ''}<h1>${title}</h1>${sub ? `<p class="sub">${sub}</p>` : ''}</div>${actions ? `<div class="ph-a">${actions}</div>` : ''}</header>`;
const cardHead = (title, extra = '') => `<div class="card-h"><h2>${title}</h2>${extra}</div>`;
const field = (id, label, input, hint = '') =>
  `<div class="field"><label class="label" for="${id}">${label}</label>${input}${hint ? `<p class="hint" id="${id}-hint">${hint}</p>` : ''}</div>`;
const check = (name, title, sub, on) =>
  `<label class="check"><input type="checkbox" name="${name}"${on ? ' checked' : ''}><span><strong>${title}</strong><small>${sub}</small></span></label>`;
const empty = (text, action = '') => `<div class="empty"><p>${text}</p>${action}</div>`;
const pad = html => `<div style="padding:16px 20px">${html}</div>`;
const notFound = () => header('', 'Page introuvable', 'Cette page n’existe pas ou plus', '<a class="btn" href="#/">Tableau de bord</a>');

const source = id => S.sources.find(s => s.id === id);
const shortName = path => path.split('/').pop();
const projName = p => p.path ? shortName(p.path) : source(p.source_id)?.name || 'racine';
const family = p => p.path.includes('/') ? p.path.slice(0, p.path.lastIndexOf('/')) : '';
const hostRuns = h => S.runs.flatMap(r => r.targets.filter(t => t.host_id === h.id).map(t => ({...r, hstatus: t.status})));
const envState = n => S.env.includes(n) ? 'set' : S.shell_env.includes(n) ? 'shell' : 'missing';
const usedEnv = () => {
  const m = {};
  for (const p of S.projects) for (const n of p.env) (m[n] ||= []).push(p);
  return m;
};

const RUN_COLS = '150px minmax(0,1.5fr) minmax(0,1fr) 130px 100px';
const runRows = runs => runs.length ? `<div class="rows" style="--cols:${RUN_COLS}">
  <div class="row-h"><span>Statut</span><span>Projet</span><span>Hôtes</span><span>Début</span><span>Durée</span></div>
  ${runs.map(r => `<a class="row" href="#/executions/${r.id}" data-status="${r.status}"
      data-filter="${esc(`${r.project} ${r.playbook} ${r.targets.map(t => t.name).join(' ')}`.toLowerCase())}">
    ${status(r.status)}
    <span><strong>${esc(shortName(r.project))} · ${esc(r.playbook)}</strong><small>#${r.id} · ${esc(r.project)}${r.options.check ? ' · mode test' : ''}${r.options.tags.length ? ` · ${esc(r.options.tags.join(', '))}` : ''}</small></span>
    <span class="muted">${r.targets.map(t => esc(t.name)).join(', ') || '—'}</span>
    <span class="muted">${fmt(r.started_at)}</span>
    <span class="muted">${r.status === 'running' ? '…' : dur(r.started_at, r.ended_at)}</span>
  </a>`).join('')}</div>`
  : pad(empty('Aucune exécution pour l’instant', '<a class="btn sm ghost" href="#/projets">Lancer un playbook</a>'));

// ---------- Mini rendu Markdown (README) : tout est échappé avant mise en forme ----------

function md(src) {
  const inline = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  const lines = src.replace(/\r/g, '').split('\n'), out = [];
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    let m;
    if (l.startsWith('```')) {
      const buf = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) buf.push(lines[i]);
      i++;
      out.push(`<pre class="code">${esc(buf.join('\n'))}</pre>`);
    } else if ((m = l.match(/^(#{1,4})\s+(.*)/))) {
      out.push(`<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`);
      i++;
    } else if (/^\s*\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      const head = rows.length > 1 && rows[1].every(c => /^:?-{2,}:?$/.test(c));
      const body = head ? rows.slice(2) : rows;
      out.push(`<div class="table-wrap"><table>${head ? `<thead><tr>${rows[0].map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^\s*[-*]\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*[-*]\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i])) item += ` ${lines[i++].trim()}`;
        items.push(`<li>${inline(item)}</li>`);
      }
      out.push(`<ul>${items.join('')}</ul>`);
    } else if (!l.trim()) {
      i++;
    } else {
      const para = [];
      do para.push(lines[i++]); while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*\||\s*[-*]\s)/.test(lines[i]));
      out.push(`<p>${inline(para.join(' '))}</p>`);
    }
  }
  return out.join('');
}

// ---------- Vues ----------

// Frise : exécutions des 30 derniers jours, empilées par statut
function timeline() {
  if (!S.runs.length) return '';
  const DAYS = 30, now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const cols = Array.from({length: DAYS}, (_, i) => ({date: new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS - 1 - i)), ok: 0, err: 0, off: 0, run: 0}));
  for (const r of S.runs) {
    const d = new Date(r.started_at);
    const col = cols[DAYS - 1 - Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5)];
    const tone = RUN_ST[r.status]?.[1];
    if (col) col[['ok', 'err', 'run'].includes(tone) ? tone : 'off']++;
  }
  const sum = c => c.ok + c.err + c.off + c.run;
  const total = cols.reduce((n, c) => n + sum(c), 0), fails = cols.reduce((n, c) => n + c.err, 0), max = Math.max(1, ...cols.map(sum));
  const day = d => d.toLocaleDateString('fr-FR', {day: 'numeric', month: 'short'});
  const summary = total ? `${plural(total, 'exécution')}${fails ? `, dont ${plural(fails, 'échec')}` : ''}` : 'Aucune exécution';
  const KEY = [['ok', 'Réussi'], ['err', 'Échec ou injoignable'], ['run', 'En cours'], ['off', 'Annulé ou interrompu']];
  return `<section class="card">${cardHead('Déploiements des 30 derniers jours', `<span class="mono-s">${summary}</span>`)}
    <div class="tl" role="img" aria-label="${summary} sur 30 jours">${cols.map(c => `<span class="tl-day" title="${day(c.date)} : ${sum(c) ? plural(sum(c), 'exécution') : 'aucune exécution'}${c.err ? `, ${plural(c.err, 'échec')}` : ''}">${sum(c)
      ? `<span class="tl-bar" style="height:${Math.round(sum(c) / max * 100)}%">${['run', 'err', 'off', 'ok'].filter(k => c[k]).map(k => `<i class="${k}" style="flex-grow:${c[k]}"></i>`).join('')}</span>` : ''}</span>`).join('')}</div>
    <div class="tl-axis mono-s" aria-hidden="true"><span>${day(cols[0].date)}</span><span>${day(cols[15].date)}</span><span>aujourd’hui</span></div>
    <ul class="tl-key">${KEY.map(([k, l]) => `<li><i class="${k}"></i>${l}</li>`).join('')}</ul>
  </section>`;
}

function dashboard() {
  const running = S.runs.filter(r => r.status === 'running');
  const missing = Object.keys(usedEnv()).filter(n => envState(n) === 'missing');
  const alerts = [
    !S.sources.length && `<div class="alert"><p>Commence par indiquer où sont tes playbooks</p><a class="btn sm" href="#/sources">Ajouter une source</a></div>`,
    missing.length && `<div class="alert warn"><span class="st warn">À définir</span><p>${missing.length > 1 ? `${missing.length} variables d’environnement lues par tes playbooks ne sont pas définies` : 'Une variable d’environnement lue par tes playbooks n’est pas définie'} : ${missing.map(n => `<code>${esc(n)}</code>`).join(', ')}</p><a class="btn sm ghost" href="#/environnement">Définir</a></div>`,
    ...S.sources.filter(s => s.error).map(s => `<div class="alert err">${status('failed')}<p>Source <strong>${esc(s.name)}</strong> : ${esc(s.error)}</p><a class="btn sm ghost" href="#/sources">Voir</a></div>`),
  ].filter(Boolean).join('');
  const tiles = [['Projets', S.projects.length, 'projets'], ['Hôtes', S.hosts.length, 'hotes'],
    ['En cours', running.length, 'executions', running.length > 0], ['Exécutions', S.run_count, 'executions']];
  const hostList = S.hosts.length ? `<div class="rows" style="--cols:minmax(0,1fr) auto">${S.hosts.map(h => {
    const last = hostRuns(h)[0];
    return `<a class="row" href="#/hotes/${h.id}"><span><strong>${esc(h.name)}</strong><small>${last ? `${esc(shortName(last.project))} · ${fmt(last.started_at)}` : 'Jamais déployé'}</small></span>${last ? status(last.hstatus) : ''}</a>`;
  }).join('')}</div>` : pad(empty('Aucun hôte', '<a class="btn sm ghost" href="#/hotes/nouveau">Ajouter un hôte</a>'));

  return header('', 'Tableau de bord', '', '<a class="btn" href="#/projets">Nouveau déploiement</a>') + alerts + `
  <div class="stats">${tiles.map(([label, n, page, live]) => `<a class="stat${live ? ' live' : ''}" href="#/${page}"><span>${label}</span><b>${n}</b></a>`).join('')}</div>
  ${timeline()}
  <div class="cols">
    <section class="card flush">${cardHead('Dernières exécutions', '<a class="link" href="#/executions">Tout voir</a>')}${runRows(S.runs.slice(0, 8))}</section>
    <section class="card flush">${cardHead('Hôtes', '<a class="link" href="#/hotes">Gérer</a>')}${hostList}</section>
  </div>`;
}

function projects() {
  if (!S.sources.length) {
    return header('', 'Projets') + `<section class="card">${empty('Aucune source configurée : indique à OpenOps où sont tes playbooks', '<a class="btn" href="#/sources">Ajouter une source</a>')}</section>`;
  }
  const card = p => {
    const last = S.runs.find(r => r.project_id === p.id);
    return `<a class="pcard" href="#/projets/${p.id}" data-filter="${esc(`${p.path} ${p.playbooks.map(x => x.title).join(' ')}`.toLowerCase())}">
      <p class="eyebrow">${esc(family(p) || source(p.source_id)?.name)}</p>
      <h3>${esc(projName(p))}</h3>
      <p>${esc((p.playbooks.find(x => x.file === 'playbook.yml') || p.playbooks[0]).title)}</p>
      <div class="chips">${p.playbooks.map(x => `<span class="chip">${esc(x.file)}</span>`).join('')}</div>
      <div class="pcard-f">${last ? `${status(last.status)}<span class="faint">${fmt(last.started_at)}</span>` : '<span class="faint">Jamais lancé</span>'}</div>
    </a>`;
  };
  return header('', 'Projets', 'Un projet est un dossier qui contient un ou plusieurs playbooks. Choisis-en un pour le paramétrer et le lancer.',
    '<input type="search" id="q" placeholder="Filtrer les projets" aria-label="Filtrer les projets">') +
    S.sources.map(s => {
      const list = S.projects.filter(p => p.source_id === s.id);
      return `<section class="block"><div class="block-h"><h2>${esc(s.name)}</h2><span class="mono-s">${plural(list.length, 'projet')}${s.commit_sha ? ` · ${esc(s.commit_sha)}` : ''}${s.dirty ? ' · modifications locales' : ''}</span></div>
        ${list.length ? `<div class="pgrid">${list.map(card).join('')}</div>` : `<section class="card">${empty('Aucun playbook détecté dans cette source')}</section>`}</section>`;
    }).join('');
}

async function project(id, rid) {
  const p = S.projects.find(x => x.id === Number(id));
  if (!p) return notFound();
  const [info, prev] = await Promise.all([api(`/api/projects/${p.id}`), rid ? api(`/api/runs/${rid}`).catch(() => null) : null]);
  PAGE.template = info.template;
  const src = source(p.source_id);
  const o = prev?.options || {};
  const pick = prev?.playbook || (p.playbooks.find(x => x.file === 'playbook.yml') || p.playbooks[0]).file;
  const chosen = new Set(prev?.targets.map(t => t.host_id));
  const tags = [...new Set([...p.tags, ...(o.tags || [])])];
  const known = new Set(S.hosts.map(h => h.name));
  const toImport = info.inventory.filter(h => !known.has(h.name));
  const history = S.runs.filter(r => r.project_id === p.id);

  const hostList = S.hosts.length ? `<div class="list">${S.hosts.map(h => {
    const t = history.find(r => r.targets.some(t => t.host_id === h.id))?.targets.find(t => t.host_id === h.id);
    return `<label class="check"><input type="checkbox" name="host" value="${h.id}"${chosen.has(h.id) ? ' checked' : ''}>
      <span><strong>${esc(h.name)}</strong><small>${esc(h.address)}:${h.port}${h.groups ? ` · ${esc(h.groups.replaceAll(',', ', '))}` : ''}${t ? ' · dernier passage de ce projet :' : ''}</small></span>${t ? status(t.status) : ''}</label>`;
  }).join('')}</div>` : empty(`Aucun hôte dans OpenOps.${toImport.length ? ' Importe ceux de inventory.ini avec le bouton Importer, ou ajoutes-en un.' : ''}`, '<a class="btn sm ghost" href="#/hotes/nouveau">Ajouter un hôte</a>');

  return header(`<a href="#/projets">Projets</a> / ${esc(src?.name)}${family(p) ? ` / ${esc(family(p))}` : ''}`, esc(projName(p)),
    esc((p.playbooks.find(x => x.file === pick) || p.playbooks[0]).title), prev ? `<span class="chip">Repris de l’exécution #${prev.id}</span>` : '') + `
  <div class="split">
    <form class="stack" data-form="run">
      <input type="hidden" name="project_id" value="${p.id}">
      <section class="card" role="group" aria-labelledby="t-pb">${cardHead('<span id="t-pb">Playbook</span>')}
        <div class="list">${p.playbooks.map(x => `<label class="opt"><input type="radio" name="playbook" value="${esc(x.file)}"${x.file === pick ? ' checked' : ''}><span><strong>${esc(x.file)}</strong><small>${esc(x.title || 'Sans nom')}</small></span></label>`).join('')}</div>
      </section>
      <section class="card" role="group" aria-labelledby="t-hosts">${cardHead('<span id="t-hosts">Hôtes cibles</span>', `<a class="link" href="#/hotes/nouveau">Ajouter</a>`)}${hostList}</section>
      <section class="card">${cardHead('Variables locales', '<span class="mono-s">group_vars/all/90-local.yml</span>')}
        <textarea class="tall" id="vars" name="vars" wrap="off" spellcheck="false" aria-label="Variables locales, en YAML" aria-describedby="vars-hint">${esc(p.vars)}</textarea>
        <p class="hint" id="vars-hint">Valeurs propres à ce déploiement (utilisateur, ports, jetons). Écrites dans une copie du projet au lancement : ton dossier n’est jamais modifié. Les variables d’un hôte restent prioritaires.</p>
        <div class="actions" style="margin-top:16px"><button type="button" class="btn sm ghost" data-act="savevars" data-id="${p.id}">Enregistrer</button>${info.template ? '<button type="button" class="btn sm ghost" data-act="template">Repartir du modèle</button>' : ''}</div>
      </section>
      <section class="card">${cardHead('Options')}
        ${tags.length ? `<p class="label" id="t-tags">Tags</p><div class="chips" role="group" aria-labelledby="t-tags" style="margin:8px 0 16px">${tags.map(t => `<label class="toggle"><input type="checkbox" name="tags" value="${esc(t)}"${o.tags?.includes(t) ? ' checked' : ''}><span>${esc(t)}</span></label>`).join('')}</div>` : ''}
        ${field('more-tags', tags.length ? 'Autres tags' : 'Tags', '<input id="more-tags" name="more_tags" placeholder="tag1,tag2" autocomplete="off" aria-describedby="more-tags-hint">', 'Sans tag sélectionné, tout le playbook est joué')}
        <div class="checks">
          ${check('check', 'Mode test', '--check : simule sans rien modifier', o.check)}
          ${check('diff', 'Différences', '--diff : montre ce qui change', o.diff)}
          ${info.requirements ? check('galaxy', 'Collections', 'installe requirements.yml avant', o.galaxy) : ''}
        </div>
        ${field('verbosity', 'Verbosité', `<select id="verbosity" name="verbosity">${['Normale', '-v', '-vv', '-vvv', '-vvvv'].map((l, i) => `<option value="${i}"${(o.verbosity || 0) === i ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
        <details class="sub"><summary>Premier lancement : mots de passe</summary>
          <div class="grid2">
            ${field('ssh-pass', 'Mot de passe SSH', '<input id="ssh-pass" name="ssh_password" type="password" autocomplete="off">')}
            ${field('become-pass', 'Mot de passe sudo', '<input id="become-pass" name="become_password" type="password" autocomplete="off">')}
          </div>
          <p class="hint">Équivalent de --ask-pass et --ask-become-pass, tant que ta clé n’est pas autorisée sur l’hôte. Utilisés pour ce lancement uniquement, jamais enregistrés.</p>
        </details>
      </section>
      <div class="submit-bar"><span class="faint">Le journal s’affiche en direct</span><button class="btn" type="submit">Lancer le déploiement</button></div>
    </form>
    <aside class="stack">
      <section class="card">${cardHead('Projet')}
        <dl class="kv"><dt>Dossier</dt><dd class="mono-s">${esc(info.dir)}</dd><dt>Commit</dt><dd class="mono-s">${esc(src?.commit_sha || '—')}${src?.dirty ? ' · modifié' : ''}</dd>
        <dt>Collections</dt><dd>${info.requirements ? 'requirements.yml' : 'aucune'}</dd></dl>
      </section>
      ${p.env.length ? `<section class="card">${cardHead('Environnement', '<a class="link" href="#/environnement">Gérer</a>')}
        <dl class="kv">${p.env.map(n => `<dt>${esc(n)}</dt><dd>${status(envState(n), ENV_ST)}</dd>`).join('')}</dl>
        <p class="hint" style="margin-top:16px">Lues au lancement par lookup('env')</p></section>` : ''}
      ${toImport.length ? `<section class="card">${cardHead('inventory.ini')}
        <p class="muted" style="margin:0 0 16px">${toImport.length > 1 ? `${toImport.length} hôtes de ce projet ne sont pas encore dans OpenOps` : 'Un hôte de ce projet n’est pas encore dans OpenOps'} : ${toImport.map(h => `<strong>${esc(h.name)}</strong>`).join(', ')}</p>
        <button class="btn sm ghost" data-act="import" data-id="${p.id}">Importer</button></section>` : ''}
      <section class="card flush">${cardHead('Historique', `<span class="faint">${plural(history.length, 'exécution')}</span>`)}${history.length
        ? `<div class="rows" style="--cols:minmax(0,1fr) auto">${history.slice(0, 6).map(r => `<a class="row" href="#/executions/${r.id}"><span><strong>${esc(r.playbook)} · ${r.targets.map(t => esc(t.name)).join(', ')}</strong><small>#${r.id} · ${fmt(r.started_at)}</small></span>${status(r.status)}</a>`).join('')}</div>`
        : pad(empty('Jamais lancé'))}</section>
      ${info.readme ? `<details class="card fold"><summary>README</summary><div class="md">${md(info.readme)}</div></details>` : ''}
      ${info.defaults.map(f => `<details class="card fold"><summary>${esc(f.path)}</summary><pre class="code">${esc(f.text)}</pre></details>`).join('')}
    </aside>
  </div>`;
}

function hosts() {
  const add = '<a class="btn" href="#/hotes/nouveau">Ajouter un hôte</a>';
  if (!S.hosts.length) {
    return header('', 'Hôtes', '', add) + `<section class="card">${empty('Aucun hôte pour l’instant. Ajoute-en un, ou importe ceux d’un inventory.ini depuis la page d’un projet.')}</section>`;
  }
  return header('', 'Hôtes', 'Tes machines, leur état de connexion et ce qui y a été déployé', add) + `
  <section class="card flush"><div class="rows" style="--cols:minmax(0,1.1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.3fr) 140px">
    <div class="row-h"><span>Hôte</span><span>Adresse</span><span>Système</span><span>Dernier déploiement</span><span>Connexion</span></div>
    ${S.hosts.map(h => {
      const last = hostRuns(h)[0];
      return `<a class="row" href="#/hotes/${h.id}">
        <span><strong>${esc(h.name)}</strong><small>${esc(h.groups.replaceAll(',', ', ')) || 'sans groupe'}</small></span>
        <span class="mono-s">${esc(h.address)}:${h.port}</span>
        <span class="muted">${esc(h.check_info.os || '—')}</span>
        <span>${last ? `${status(last.hstatus)}<small>${esc(shortName(last.project))} · ${fmt(last.started_at)}</small>` : '<span class="faint">Jamais déployé</span>'}</span>
        <span>${h.check_status ? status(h.check_status, CONN_ST) : '<span class="faint">Non testé</span>'}</span>
      </a>`;
    }).join('')}
  </div></section>`;
}

function host(id) {
  const h = S.hosts.find(x => x.id === Number(id));
  if (!h) return notFound();
  const hist = hostRuns(h), seen = new Set();
  const perProject = hist.filter(r => !seen.has(r.project) && seen.add(r.project));
  const ci = h.check_info;
  const tagsOf = r => `${r.options.check ? ' · mode test' : ''}${r.options.tags.length ? ` · ${esc(r.options.tags.join(', '))}` : ''}`;
  return header('<a href="#/hotes">Hôtes</a>', esc(h.name), `<span class="mono-s">${esc(h.address)}:${h.port}</span>`,
    `<button class="btn ghost" data-act="test" data-id="${h.id}">Tester la connexion</button><a class="btn ghost" href="#/hotes/${h.id}/modifier">Modifier</a>`) + `
  <div class="split">
    <div class="stack">
      <section class="card flush">${cardHead('Déployé sur cet hôte', `<span class="faint">${plural(perProject.length, 'projet')}</span>`)}${perProject.length
        ? `<div class="rows" style="--cols:minmax(0,1fr) 150px 130px">${perProject.map(r => `<a class="row" href="#/executions/${r.id}"><span><strong>${esc(shortName(r.project))} · ${esc(r.playbook)}</strong><small>${esc(r.project)} @ ${esc(r.commit_sha || '—')}${tagsOf(r)}</small></span>${status(r.hstatus)}<span class="muted">${fmt(r.started_at)}</span></a>`).join('')}</div>`
        : pad(empty('Aucun playbook déployé sur cet hôte', '<a class="btn sm ghost" href="#/projets">Choisir un projet</a>'))}</section>
      <section class="card flush">${cardHead('Historique', `<span class="faint">${plural(hist.length, 'exécution')}</span>`)}${hist.length
        ? `<div class="rows" style="--cols:150px minmax(0,1fr) 130px">${hist.map(r => `<a class="row" href="#/executions/${r.id}">${status(r.hstatus)}<span><strong>${esc(shortName(r.project))} · ${esc(r.playbook)}</strong><small>#${r.id}${tagsOf(r)}</small></span><span class="muted">${fmt(r.started_at)}</span></a>`).join('')}</div>`
        : pad(empty('Rien pour l’instant'))}</section>
    </div>
    <aside class="stack">
      <section class="card">${cardHead('Connexion', h.check_status ? status(h.check_status, CONN_ST) : '')}${h.check_status
        ? `<dl class="kv">${ci.os ? `<dt>Système</dt><dd>${esc(ci.os)}</dd><dt>Nom</dt><dd>${esc(ci.hostname)}</dd><dt>Noyau</dt><dd class="mono-s">${esc(ci.kernel)}</dd><dt>Archi</dt><dd>${esc(ci.arch)}</dd>` : ''}${ci.msg ? `<dt>Erreur</dt><dd class="mono-s">${esc(ci.msg)}</dd>` : ''}<dt>Testé le</dt><dd>${fmt(h.checked_at)}</dd></dl>`
        : '<p class="muted" style="margin:0">Pas encore testé. Le test se connecte en SSH et lit le système de la machine.</p>'}</section>
      <section class="card">${cardHead('Configuration')}
        <dl class="kv"><dt>Adresse</dt><dd class="mono-s">${esc(h.address)}:${h.port}</dd>
        <dt>Clé SSH</dt><dd class="mono-s">${esc(h.key_file) || '<span class="faint">agent SSH</span>'}</dd>
        <dt>Test</dt><dd>${esc(h.user) || '<span class="faint">utilisateur courant</span>'}</dd>
        <dt>Groupes</dt><dd>${esc(h.groups.replaceAll(',', ', ')) || '—'}</dd></dl>
        ${h.vars.trim() ? `<p class="label" style="margin:20px 0 8px">Variables d’hôte</p><pre class="code">${esc(h.vars)}</pre>` : ''}
        ${h.notes.trim() ? `<p class="label" style="margin:20px 0 8px">Notes</p><p class="muted" style="margin:0;white-space:pre-wrap">${esc(h.notes)}</p>` : ''}
      </section>
    </aside>
  </div>`;
}

function hostForm(id) {
  const h = id ? S.hosts.find(x => x.id === Number(id)) : null;
  if (id && !h) return notFound();
  return header('<a href="#/hotes">Hôtes</a>', h ? `Modifier ${esc(h.name)}` : 'Nouvel hôte') + `
  <form class="card" data-form="host" style="max-width:880px">
    ${h ? `<input type="hidden" name="id" value="${h.id}">` : ''}
    <div class="grid2">
      ${field('h-name', 'Nom', `<input id="h-name" name="name" required value="${esc(h?.name)}" placeholder="vps-paris" autocomplete="off" spellcheck="false" aria-describedby="h-name-hint">`, 'Nom dans l’inventaire : lettres, chiffres, point, tiret')}
      ${field('h-address', 'Adresse', `<input id="h-address" name="address" required value="${esc(h?.address)}" placeholder="203.0.113.10" autocomplete="off" spellcheck="false">`)}
      ${field('h-port', 'Port SSH', `<input id="h-port" name="port" type="number" min="1" max="65535" value="${h?.port ?? 22}">`)}
      ${field('h-key', 'Clé privée SSH', `<input id="h-key" name="key_file" value="${esc(h?.key_file)}" placeholder="~/.ssh/id_ed25519" autocomplete="off" spellcheck="false" aria-describedby="h-key-hint">`, 'Vide : celle de ton agent SSH')}
      ${field('h-user', 'Utilisateur pour le test', `<input id="h-user" name="user" value="${esc(h?.user)}" placeholder="deploy" autocomplete="off" spellcheck="false" aria-describedby="h-user-hint">`, 'Sert au test de connexion. Les playbooks se connectent avec leur propre utilisateur (deploy_user).')}
      ${field('h-groups', 'Groupes', `<input id="h-groups" name="groups" value="${esc(h?.groups)}" placeholder="servers" autocomplete="off" spellcheck="false" aria-describedby="h-groups-hint">`, 'Séparés par des virgules')}
    </div>
    ${field('h-vars', 'Variables d’hôte', `<textarea id="h-vars" name="vars" wrap="off" spellcheck="false" placeholder="ansible_become: true" aria-describedby="h-vars-hint">${esc(h?.vars)}</textarea>`, 'YAML, comme un fichier host_vars. Prioritaires sur les variables locales du projet.')}
    ${field('h-notes', 'Notes', `<textarea id="h-notes" name="notes" style="font:inherit">${esc(h?.notes)}</textarea>`)}
    <div class="actions">
      <button class="btn" type="submit">Enregistrer</button><a class="btn ghost" href="${h ? `#/hotes/${h.id}` : '#/hotes'}">Annuler</a>
      ${h ? `<button type="button" class="btn danger" data-act="delhost" data-id="${h.id}" style="margin-left:auto">Supprimer</button>` : ''}
    </div>
  </form>`;
}

function runs() {
  const shown = S.runs.length < S.run_count ? `, dont les ${S.runs.length} plus récentes affichées` : '';
  return header('', 'Exécutions', `${plural(S.run_count, 'exécution')} au total${shown}`,
    `<select id="fs" aria-label="Filtrer par statut"><option value="">Tous les statuts</option>${Object.entries(RUN_ST).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
     <input type="search" id="q" placeholder="Projet, playbook, hôte" aria-label="Rechercher une exécution">`) +
    `<section class="card flush">${runRows(S.runs)}</section>`;
}

async function runView(id) {
  const r = await api(`/api/runs/${id}`).catch(() => null);
  if (!r) return notFound();
  const o = r.options;
  const opts = [o.check && 'Mode test', o.diff && 'Différences', o.verbosity && `-${'v'.repeat(o.verbosity)}`, o.galaxy && 'Collections',
    o.passwords && 'Mots de passe fournis', ...o.tags.map(t => `tag ${t}`)].filter(Boolean);
  const replay = S.projects.some(p => p.id === r.project_id) ? `<a class="btn ghost" href="#/projets/${r.project_id}/${r.id}">Relancer…</a>` : '';
  return header(`<a href="#/executions">Exécutions</a> / #${r.id}`, esc(shortName(r.project)), `<span class="mono-s">${esc(r.project)}/${esc(r.playbook)} @ ${esc(r.commit_sha || '—')}</span>`,
    `${r.status === 'running' ? `<button class="btn danger" data-act="cancel" data-id="${r.id}">Annuler</button>` : ''}${replay}`) + `
  <div class="split">
    <section class="card">${cardHead('Journal', status(r.status))}<pre class="log" id="log" tabindex="0" aria-label="Journal d’exécution"></pre></section>
    <aside class="stack">
      <section class="card">${cardHead('Résumé')}
        <dl class="kv"><dt>Début</dt><dd>${fmt(r.started_at)}</dd><dt>Durée</dt><dd>${r.status === 'running' ? 'en cours' : dur(r.started_at, r.ended_at)}</dd>
        <dt>Options</dt><dd>${opts.length ? `<div class="chips">${opts.map(x => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : '—'}</dd></dl>
      </section>
      <section class="card flush">${cardHead('Hôtes')}<div class="rows" style="--cols:minmax(0,1fr) auto">${r.targets.map(t => `<a class="row" href="#/hotes/${t.host_id}"><strong>${esc(t.name)}</strong>${status(t.status)}</a>`).join('')}</div></section>
      ${r.vars.trim() ? `<details class="card fold"><summary>Variables locales utilisées</summary><pre class="code">${esc(r.vars)}</pre></details>` : ''}
    </aside>
  </div>`;
}

const LOG_STYLE = [[/^(fatal|failed):|^ERROR!|^Erreur OpenOps|FAILED!/, 'l-err'], [/^changed:/, 'l-chg'], [/^ok:/, 'l-ok'],
  [/^(skipping|included):/, 'l-skip'], [/^(PLAY|TASK|RUNNING HANDLER)\b/, 'l-head'], [/^\[(WARNING|DEPRECATION)/, 'l-warn'], [/^(\$ |# )/, 'l-cmd']];

function followLog(id) {
  const pre = $('#log');
  let offset = 0, live = false;
  const tick = async () => {
    try {
      const r = await api(`/api/runs/${id}/log?offset=${offset}`);
      if (!pre.isConnected) return;
      const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      const frag = document.createDocumentFragment();
      for (const line of r.text ? r.text.split(/(?<=\n)/) : []) {
        const span = document.createElement('span');
        span.className = LOG_STYLE.find(([re]) => re.test(line))?.[1] || '';
        span.textContent = line;
        frag.append(span);
      }
      pre.append(frag);
      offset = r.offset;
      if (atEnd) pre.scrollTop = pre.scrollHeight;
      if (r.status === 'running') { live = true; timer = setTimeout(tick, 1000); } else if (live) await load(); // fin : statuts à jour
    } catch (err) { toast(err.message, true); }
  };
  tick();
}

function envView() {
  const used = usedEnv();
  const names = [...new Set([...S.env, ...Object.keys(used)])].sort();
  return header('', 'Environnement', 'Variables d’environnement passées à ansible-playbook : tes playbooks les lisent avec lookup(\'env\'). Les valeurs restent sur le serveur, l’interface ne les affiche jamais.') + `
  <div class="split">
    <section class="card flush">${names.length ? `<div class="rows" style="--cols:minmax(0,1fr) 180px minmax(0,1fr) auto">
      <div class="row-h"><span>Nom</span><span>État</span><span>Lue par</span><span></span></div>
      ${names.map(n => `<div class="row"><code>${esc(n)}</code>${status(envState(n), ENV_ST)}
        <span>${used[n] ? `<strong>${plural(used[n].length, 'projet')}</strong><small>${esc([...new Set(used[n].map(p => family(p) || projName(p)))].join(', '))}</small>` : '<span class="faint">aucun projet</span>'}</span>
        <span class="row-actions"><button class="btn sm ghost" data-act="editenv" data-id="${esc(n)}">${S.env.includes(n) ? 'Remplacer' : 'Définir'}</button>${S.env.includes(n) ? `<button class="btn sm danger" data-act="delenv" data-id="${esc(n)}">Supprimer</button>` : ''}</span></div>`).join('')}
    </div>` : pad(empty('Aucune variable lue par tes playbooks, et aucune enregistrée'))}</section>
    <form class="card" data-form="env">${cardHead('Définir une variable')}
      ${field('e-name', 'Nom', '<input id="e-name" name="name" required placeholder="NEXTDNS_ID" autocomplete="off" spellcheck="false">')}
      ${field('e-value', 'Valeur', '<input id="e-value" name="value" type="password" required autocomplete="off" spellcheck="false" aria-describedby="e-value-hint">', 'Remplace la valeur éventuelle du shell qui a lancé OpenOps')}
      <button class="btn" type="submit">Enregistrer</button>
    </form>
  </div>`;
}

function sourcesView() {
  const card = s => `<article class="card">
    <div class="card-h"><div><p class="eyebrow" style="margin-bottom:4px">${s.kind === 'local' ? 'Dossier local' : 'Dépôt Git'}</p><h2>${esc(s.name)}</h2></div>
      <div class="actions"><button class="btn sm ghost" data-act="sync" data-id="${s.id}">${s.kind === 'local' ? 'Relire' : 'Synchroniser'}</button><button class="btn sm danger" data-act="delsource" data-id="${s.id}" data-kind="${s.kind}">Retirer</button></div></div>
    <p class="mono-s" style="margin:0 0 16px">${esc(s.location)}</p>
    <dl class="kv">${s.kind === 'git' ? `<dt>Branche</dt><dd>${esc(s.branch || 'par défaut')}${s.has_token ? ' · jeton enregistré' : ''}</dd>` : ''}
      <dt>Commit</dt><dd class="mono-s">${esc(s.commit_sha || '—')}${s.dirty ? ' · modifications locales non commitées' : ''}</dd>
      <dt>Projets</dt><dd>${S.projects.filter(p => p.source_id === s.id).length}</dd><dt>Lu le</dt><dd>${fmt(s.synced_at)}</dd></dl>
    ${s.error ? `<div class="alert err" style="margin:16px 0 0">${status('failed')}<p>${esc(s.error)}</p></div>` : ''}
  </article>`;
  return header('', 'Sources', 'Où OpenOps lit tes playbooks : un dossier local, lu sans jamais être modifié, ou un dépôt Git GitHub ou Forgejo, public ou privé') + `
  <div class="split">
    <div class="stack">${S.sources.map(card).join('') || `<section class="card">${empty('Aucune source pour l’instant')}</section>`}</div>
    <form class="card" data-form="source">${cardHead('Ajouter une source')}
      <div class="seg" role="radiogroup" aria-label="Type de source"><label><input type="radio" name="kind" value="local" checked><span>Dossier local</span></label><label><input type="radio" name="kind" value="git"><span>Dépôt Git</span></label></div>
      ${field('s-name', 'Nom', '<input id="s-name" name="name" required placeholder="playbooks" autocomplete="off">')}
      <div class="if-local">${field('s-path', 'Chemin du dossier', '<input id="s-path" name="path" placeholder="/Volumes/External Data/DEV/playbooks" autocomplete="off" spellcheck="false" aria-describedby="s-path-hint">', 'Chemin absolu sur cette machine')}</div>
      <div class="if-git">
        ${field('s-url', 'URL du dépôt', '<input id="s-url" name="url" placeholder="https://github.com/moi/playbooks.git" autocomplete="off" spellcheck="false" aria-describedby="s-url-hint">', 'HTTPS (GitHub, Forgejo) ou SSH (git@github.com:moi/playbooks.git, avec ta clé)')}
        ${field('s-branch', 'Branche', '<input id="s-branch" name="branch" placeholder="main" autocomplete="off" spellcheck="false" aria-describedby="s-branch-hint">', 'Vide : branche par défaut')}
        ${field('s-token', 'Jeton d’accès', '<input id="s-token" name="token" type="password" autocomplete="off" aria-describedby="s-token-hint">', 'Dépôt privé en HTTPS. GitHub : jeton fin en lecture « Contents ». Forgejo : portée read:repository.')}
      </div>
      <button class="btn" type="submit">Ajouter</button>
    </form>
  </div>`;
}

// ---------- Routage ----------

const ROUTES = {
  '': dashboard,
  projets: (a, b) => a ? project(a, b) : projects(),
  hotes: (a, b) => a === 'nouveau' ? hostForm() : b === 'modifier' ? hostForm(a) : a ? host(a) : hosts(),
  executions: a => a ? runView(a) : runs(),
  environnement: envView,
  sources: sourcesView,
};
let seq = 0;

function applyFilter() {
  const q = $('#q'), fs = $('#fs');
  if (q) q.value = filt.q;
  if (fs) fs.value = filt.fs;
  const t = filt.q.trim().toLowerCase();
  for (const el of document.querySelectorAll('[data-filter]')) {
    el.hidden = Boolean((t && !el.dataset.filter.includes(t)) || (filt.fs && el.dataset.status !== filt.fs));
  }
}

async function render() {
  const my = ++seq;
  clearTimeout(timer);
  PAGE = {};
  const [page = '', a, b] = location.hash.replace(/^#\/?/, '').split('/');
  let html;
  try { html = await (ROUTES[page] || notFound)(a, b); } catch (err) { html = header('', 'Erreur', esc(err.message)); }
  if (my !== seq) return;
  $('#main').innerHTML = html;
  for (const l of document.querySelectorAll('.nav a')) {
    if (l.dataset.page === page) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
  }
  applyFilter();
  if (page === 'executions' && a) return followLog(a);
  // Vues sans saisie : rafraîchies tant qu'un déploiement tourne (sauf pendant une saisie dans un filtre)
  const viewOnly = ['', 'executions', 'hotes'].includes(page) && a !== 'nouveau' && b !== 'modifier';
  if (viewOnly && S.runs.some(r => r.status === 'running')) {
    const again = () => { timer = document.activeElement?.matches('input, select, textarea') ? setTimeout(again, 3000) : (load(), 0); };
    timer = setTimeout(again, 3000);
  }
}

// ---------- Actions ----------

const FORMS = {
  async source(fd) {
    const kind = fd.get('kind');
    await api('/api/sources', {name: fd.get('name'), kind, location: kind === 'local' ? fd.get('path') : fd.get('url'), branch: fd.get('branch') || '', token: fd.get('token') || ''});
    toast('Source ajoutée');
    await load(false);
    location.hash = '#/projets';
  },
  async host(fd) {
    const d = Object.fromEntries(fd);
    const {id} = await api('/api/hosts', {...d, id: Number(d.id) || null, port: Number(d.port) || 22});
    toast('Hôte enregistré');
    await load(false);
    location.hash = `#/hotes/${id}`;
  },
  async env(fd) {
    await api('/api/env', {name: fd.get('name'), value: fd.get('value')});
    toast(`${fd.get('name')} enregistrée`);
    await load();
  },
  async run(fd) {
    const ids = fd.getAll('host').map(Number);
    const names = S.hosts.filter(h => ids.includes(h.id)).map(h => h.name).join(', ');
    if (ids.length && !fd.has('check') && !confirm(`Lancer ${fd.get('playbook')} sur ${names} ? Les changements seront appliqués.`)) return;
    const tags = [...fd.getAll('tags'), ...String(fd.get('more_tags') || '').split(',').map(s => s.trim()).filter(Boolean)];
    const {id} = await api('/api/runs', {
      project_id: Number(fd.get('project_id')), playbook: fd.get('playbook'), host_ids: ids, vars: fd.get('vars'), tags,
      check: fd.has('check'), diff: fd.has('diff'), galaxy: fd.has('galaxy'), verbosity: Number(fd.get('verbosity')) || 0,
      ssh_password: fd.get('ssh_password') || '', become_password: fd.get('become_password') || '',
    });
    await load(false);
    location.hash = `#/executions/${id}`;
  },
};

const ACTS = {
  async sync(id, b) {
    b.textContent = 'Lecture…';
    try { await api(`/api/sources/${id}/sync`, {}); toast('Source relue'); } finally { await load(); }
  },
  async delsource(id, b) {
    const msg = b.dataset.kind === 'local' ? 'Retirer cette source d’OpenOps ? Le dossier n’est pas touché.' : 'Retirer cette source ? Le clone local est supprimé, le dépôt distant n’est pas touché.';
    if (!confirm(msg)) return;
    await api(`/api/sources/${id}`, {}, 'DELETE');
    toast('Source retirée');
    await load();
  },
  async test(id, b) {
    b.textContent = 'Test en cours…';
    try {
      const r = await api(`/api/hosts/${id}/test`, {});
      toast(r.status === 'ok' ? `Joignable · ${r.os}` : `${CONN_ST[r.status][0]} : ${r.msg}`, r.status !== 'ok');
    } finally { await load(); }
  },
  async delhost(id) {
    if (!confirm('Supprimer cet hôte ? Son historique d’exécutions est conservé.')) return;
    await api(`/api/hosts/${id}`, {}, 'DELETE');
    toast('Hôte supprimé');
    await load(false);
    location.hash = '#/hotes';
  },
  async delenv(name) {
    if (!confirm(`Supprimer ${name} ?`)) return;
    await api(`/api/env/${name}`, {}, 'DELETE');
    toast(`${name} supprimée`);
    await load();
  },
  editenv(name) {
    $('#e-name').value = name;
    $('#e-value').value = '';
    $('#e-value').focus();
  },
  async savevars(id) {
    const vars = $('#vars').value;
    await api(`/api/projects/${id}/vars`, {vars});
    S.projects.find(p => p.id === Number(id)).vars = vars;
    toast('Variables locales enregistrées');
  },
  template() {
    if (confirm('Remplacer le contenu par le modèle du projet ? Rien n’est enregistré tant que tu ne lances pas ou n’enregistres pas.')) $('#vars').value = PAGE.template;
  },
  async import(id) {
    const r = await api(`/api/projects/${id}/import`, {});
    toast(`${plural(r.created.length, 'hôte')} importé${r.created.length > 1 ? 's' : ''}`);
    await load();
  },
  async cancel(id) {
    if (!confirm('Annuler cette exécution ? Ansible s’arrête là où il en est.')) return;
    await api(`/api/runs/${id}/cancel`, {});
    toast('Annulation demandée');
  },
};

document.addEventListener('submit', async e => {
  const f = e.target, fn = FORMS[f.dataset.form];
  if (!fn) return;
  e.preventDefault();
  const btn = f.querySelector('[type="submit"]'), label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Patiente…';
  try { await fn(new FormData(f)); } catch (err) { toast(err.message, true); } finally { btn.disabled = false; btn.textContent = label; }
});

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  b.disabled = true;
  try { await ACTS[b.dataset.act](b.dataset.id, b); } catch (err) { toast(err.message, true); } finally { b.disabled = false; }
});

document.addEventListener('input', e => {
  if (!e.target.matches('#q, #fs')) return;
  filt = {q: $('#q')?.value || '', fs: $('#fs')?.value || ''};
  applyFilter();
});

addEventListener('hashchange', async () => {
  filt = {q: '', fs: ''};
  await render();
  scrollTo(0, 0);
  $('#main').focus({preventScroll: true});
});
load().catch(err => toast(err.message, true));
