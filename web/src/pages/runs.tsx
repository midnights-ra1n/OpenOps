import { useEffect, useMemo, useRef, useState } from 'react';
import { api, dur, errMsg, fmt, plural, secs, shortName, type Ev, type Live, type Phase, type Run, type RunStatus } from '../api.ts';
import { build, taskState, totals, type Model, type StepState, type TaskView } from '../steps.ts';
import { Act, CardHead, Empty, Header, NotFound, Pad, RUN_ST, Spinner, Status, useApp, useNow } from '../ui.tsx';

const RUN_COLS = { '--cols': '150px minmax(0,1.5fr) minmax(0,1fr) 130px 100px' } as React.CSSProperties;

export function RunRows({ runs }: { runs: Run[] }) {
  if (!runs.length) return <Pad><Empty text="Aucune exécution pour l’instant"><a className="btn sm ghost" href="#/projets">Lancer un playbook</a></Empty></Pad>;
  return (
    <div className="rows" style={RUN_COLS}>
      <div className="row-h"><span>Statut</span><span>Projet</span><span>Hôtes</span><span>Début</span><span>Durée</span></div>
      {runs.map(r => (
        <a key={r.id} className="row" href={`#/executions/${r.id}`}>
          <Status s={r.status} />
          <span><strong>{shortName(r.project)} · {r.playbook}</strong><small>#{r.id} · {r.project}{r.options.check ? ' · mode test' : ''}{r.options.tags.length ? ` · ${r.options.tags.join(', ')}` : ''}</small></span>
          <span className="muted">{r.targets.map(t => t.name).join(', ') || '—'}</span>
          <span className="muted">{fmt(r.started_at)}</span>
          <span className="muted">{r.status === 'running' ? <Spinner /> : dur(r.started_at, r.ended_at)}</span>
        </a>
      ))}
    </div>
  );
}

export function RunsView() {
  const { S } = useApp();
  const [q, setQ] = useState(''), [fs, setFs] = useState('');
  const t = q.trim().toLowerCase();
  const runs = S.runs.filter(r => (!fs || r.status === fs) && (!t || `${r.project} ${r.playbook} ${r.targets.map(x => x.name).join(' ')}`.toLowerCase().includes(t)));
  const shown = S.runs.length < S.run_count ? `, dont les ${S.runs.length} plus récentes affichées` : '';
  return (
    <>
      <Header title="Exécutions" sub={`${plural(S.run_count, 'exécution')} au total${shown}`}>
        <select value={fs} onChange={e => setFs(e.target.value)} aria-label="Filtrer par statut">
          <option value="">Tous les statuts</option>
          {['ok', 'failed', 'running', 'cancelled', 'interrupted'].map(k => <option key={k} value={k}>{RUN_ST[k][0]}</option>)}
        </select>
        <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Projet, playbook, hôte" aria-label="Rechercher une exécution" />
      </Header>
      <section className="card flush"><RunRows runs={runs} /></section>
    </>
  );
}

// ---------- Une exécution, en direct ----------

const LOG_STYLE: [RegExp, string][] = [[/^(fatal|failed):|^ERROR!|^Erreur OpenOps|FAILED!/, 'l-err'], [/^changed:/, 'l-chg'], [/^ok:/, 'l-ok'],
  [/^(skipping|included):/, 'l-skip'], [/^(PLAY|TASK|RUNNING HANDLER)\b/, 'l-head'], [/^\[(WARNING|DEPRECATION)/, 'l-warn'], [/^(\$ |# )/, 'l-cmd']];

/** Ajoute du texte au journal sans re-rendu React (un journal -vvv fait des milliers de lignes). */
function appendLog(pre: HTMLPreElement | null, text: string) {
  if (!pre || !text) return;
  const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  const frag = document.createDocumentFragment();
  for (const line of text.split(/(?<=\n)/)) {
    const span = document.createElement('span');
    span.className = LOG_STYLE.find(([re]) => re.test(line))?.[1] || '';
    span.textContent = line;
    frag.append(span);
  }
  pre.append(frag);
  if (atEnd) pre.scrollTop = pre.scrollHeight;
}

const ICON: Partial<Record<StepState, string>> = { ok: 'M5 12.5l4.5 4.5L19 7.5', changed: 'M5 12.5l4.5 4.5L19 7.5', failed: 'M7 7l10 10M17 7L7 17', unreachable: 'M7 7l10 10M17 7L7 17', skipped: 'M7 12h10', cancelled: 'M7 12h10' };

function Icon({ s, small }: { s: StepState; small?: boolean }) {
  return (
    <span className={`ico ${s}${small ? ' sm' : ''}`} aria-hidden="true">
      {ICON[s] && <svg viewBox="0 0 24 24"><path d={ICON[s]} /></svg>}
    </span>
  );
}

const elapsed = (t0?: number, t1?: number, now = Date.now()) => t0 ? secs((t1 ?? now / 1000) - t0) : '';

function TaskRow({ t, live, now }: { t: TaskView; live: boolean; now: number }) {
  const s = taskState(t, live);
  const errors = Object.entries(t.hosts).filter(([, h]) => (h.status === 'failed' || h.status === 'unreachable') && h.msg);
  return (
    <li className={`task ${s}`}>
      <Icon s={s} small />
      <span className="task-n">{t.handler && <span className="chip">handler</span>} {t.name}</span>
      <span className="hosts">{Object.entries(t.hosts).map(([name, h]) => (
        <span key={name} className={`hchip ${h.status}${h.ignored ? ' ignored' : ''}`} title={`${name} : ${RUN_ST[h.status]?.[0] ?? h.status}${h.ignored ? ' (erreur ignorée)' : ''}`}>
          {h.status === 'running' && <Spinner />}{name}
        </span>
      ))}</span>
      <span className="mono-s">{elapsed(t.t0, t.t1, now)}</span>
      {errors.length > 0 && <pre className="task-err">{errors.map(([n, h]) => `${n}${h.ignored ? ' (ignorée)' : ''} : ${h.msg}`).join('\n')}</pre>}
    </li>
  );
}

function Steps({ run, m, live, now }: { run: Run; m: Model; live: boolean; now: number }) {
  const [hideSkipped, setHideSkipped] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const count = m.plays.reduce((n, p) => n + p.tasks.length, 0);
  // Suit la tâche en cours, sauf si tu es remonté lire plus haut
  useEffect(() => {
    const b = box.current;
    if (live && b && b.scrollHeight - b.scrollTop - b.clientHeight < 120) b.scrollTop = b.scrollHeight;
  }, [count, live]);
  const phases: [Phase, string, string][] = [
    ['prepare', 'Préparation', 'Copie de travail de la source, variables locales, inventaire et plugin d’étapes'],
    ...(run.options.galaxy ? [['galaxy', 'Collections', 'ansible-galaxy install -r requirements.yml'] as [Phase, string, string]] : []),
    ['playbook', 'Playbook', `${run.playbook}${count ? ` · ${plural(count, 'tâche')}` : ''}`],
  ];
  const finished = !live && run.status !== 'running';
  const tone = run.status === 'ok' ? 'ok' : run.status === 'running' ? 'pending' : run.status === 'cancelled' ? 'cancelled' : 'failed';
  const stats = m.stats ? Object.entries(m.stats) : [];
  return (
    <ol className="steps">
      {phases.map(([id, title, sub]) => {
        const p = m.phases[id];
        const s: StepState = p.state === 'pending' && finished ? 'skipped' : p.state;
        return (
          <li key={id} className={`step ${s}`}>
            <Icon s={s} />
            <div className="step-b">
              <div className="step-h"><strong>{title}</strong>{s === 'skipped' && <span className="faint">non lancée</span>}<span className="mono-s">{elapsed(p.t0, p.t1, now)}</span></div>
              <p className="faint step-sub">{sub}</p>
              {id === 'playbook' && m.plays.length > 0 && (
                <>
                  <label className="mini-check"><input type="checkbox" checked={hideSkipped} onChange={e => setHideSkipped(e.target.checked)} /> Masquer les tâches ignorées</label>
                  <div className="tasks-box" ref={box}>
                    {m.plays.map((play, i) => (
                      <div key={i} className="play">
                        <p className="play-h">{play.name || 'Play'} <span className="faint">· {plural(play.tasks.length, 'tâche')}</span></p>
                        <ul className="tasks">
                          {play.tasks.filter(t => !hideSkipped || taskState(t, live) !== 'skipped').map(t => <TaskRow key={t.id + t.t0} t={t} live={live} now={now} />)}
                        </ul>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </li>
        );
      })}
      <li className={`step ${finished ? tone : 'pending'}`}>
        <Icon s={finished ? tone as StepState : 'pending'} />
        <div className="step-b">
          <div className="step-h"><strong>Bilan</strong></div>
          {!finished ? <p className="faint step-sub">Récapitulatif par hôte à la fin du playbook</p> : stats.length ? (
            <div className="table-wrap"><table className="recap">
              <thead><tr><th>Hôte</th><th>OK</th><th>Modifiés</th><th>Échecs</th><th>Injoignable</th><th>Ignorés</th><th>Statut</th></tr></thead>
              <tbody>{stats.map(([h, x]) => (
                <tr key={h}><td><strong>{h}</strong></td><td>{x.ok}</td><td>{x.changed}</td><td className={x.failures ? 'bad' : ''}>{x.failures}</td><td className={x.unreachable ? 'bad' : ''}>{x.unreachable}</td><td>{x.skipped}</td>
                  <td><Status s={run.targets.find(t => t.name === h)?.status ?? (x.failures || x.unreachable ? 'failed' : 'ok')} /></td></tr>
              ))}</tbody>
            </table></div>
          ) : <p className="faint step-sub">Le playbook n’a pas produit de récapitulatif : voir le journal brut.</p>}
        </div>
      </li>
    </ol>
  );
}

export function RunView({ id }: { id: number }) {
  const { S, reload, toast } = useApp();
  const [run, setRun] = useState<Run | null | undefined>(undefined);
  const [events, setEvents] = useState<Ev[]>([]);
  const [status, setStatus] = useState<RunStatus | ''>('');
  const [tab, setTab] = useState<'steps' | 'log'>('steps');
  const pre = useRef<HTMLPreElement>(null);

  useEffect(() => { api<Run>(`/api/runs/${id}`).then(setRun, () => setRun(null)); }, [id]);
  useEffect(() => {
    if (!run) return;
    let off = 0, evOff = 0, timer = 0, stop = false, first = true, wasLive = false;
    const tick = async () => {
      try {
        const r = await api<Live>(`/api/runs/${id}/live?log=${off}&events=${evOff}`);
        if (stop) return;
        appendLog(pre.current, r.text);
        [off, evOff] = [r.offset, r.events_offset];
        if (r.events.length) setEvents(e => [...e, ...r.events]);
        if (first && !r.events.length && r.status !== 'running') setTab('log'); // exécution d'avant les étapes
        first = false;
        setStatus(r.status);
        if (r.status === 'running') { wasLive = true; timer = window.setTimeout(tick, 800); }
        else if (wasLive) { setRun(await api<Run>(`/api/runs/${id}`)); await reload(); } // fin : statuts à jour
      } catch (e) { if (!stop) toast(errMsg(e), true); }
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [run?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const m = useMemo(() => build(events), [events]);
  const live = (status || run?.status) === 'running';
  const now = useNow(live);
  if (run === undefined) return <p className="loading"><Spinner /> Chargement…</p>;
  if (!run) return <NotFound />;

  const st = (status || run.status) as RunStatus;
  const n = totals(m);
  const o = run.options;
  const opts = [o.check && 'Mode test', o.diff && 'Différences', o.verbosity > 0 && `-${'v'.repeat(o.verbosity)}`, o.galaxy && 'Collections',
    o.passwords && 'Mots de passe fournis', ...o.tags.map(t => `tag ${t}`)].filter(Boolean) as string[];
  const replay = S.projects.some(p => p.id === run.project_id);
  const cur = m.current;
  const curHosts = cur ? Object.entries(cur.hosts).filter(([, h]) => h.status === 'running').map(([name]) => name) : [];
  const phaseName = { prepare: 'Préparation de la copie de travail', galaxy: 'Installation des collections', playbook: 'Démarrage du playbook' };
  const runningPhase = (Object.keys(m.phases) as Phase[]).find(k => m.phases[k].state === 'running');
  const headline = live
    ? cur ? <>{cur.name}{curHosts.length > 0 && <span className="faint"> · {curHosts.join(', ')}</span>}</> : runningPhase ? phaseName[runningPhase] : 'Lancement…'
    : { ok: 'Déploiement terminé', failed: 'Le déploiement a échoué', cancelled: 'Déploiement annulé', interrupted: 'Interrompu par un arrêt du serveur' }[st as string] ?? RUN_ST[st]?.[0];
  return (
    <>
      <Header eyebrow={<><a href="#/executions">Exécutions</a> / #{run.id}</>} title={shortName(run.project)} sub={<span className="mono-s">{run.project}/{run.playbook} @ {run.commit_sha || '—'}</span>}>
        {live && <Act className="btn danger" busyLabel="Annulation…" onClick={async () => {
          if (!confirm('Annuler cette exécution ? Ansible s’arrête là où il en est.')) return;
          await api(`/api/runs/${run.id}/cancel`, {});
          toast('Annulation demandée');
        }}>Annuler</Act>}
        {replay && <a className="btn ghost" href={`#/projets/${run.project_id}/${run.id}`}>Relancer…</a>}
      </Header>

      <section className={`card runbar ${live ? 'live' : st}`} aria-live="polite">
        <div className="runbar-top">
          <Status s={st} />
          <strong className="runbar-h">{live && <Spinner />}{headline}</strong>
          <span className="mono-s">{live ? secs((now - new Date(run.started_at).getTime()) / 1000) : dur(run.started_at, run.ended_at)}</span>
        </div>
        <div className={`bar ${live ? 'live' : RUN_ST[st]?.[1]}`}><i /></div>
        <dl className="counts">
          <div><dt>Tâches</dt><dd>{n.tasks}</dd></div><div><dt>OK</dt><dd>{n.ok}</dd></div><div><dt>Modifiés</dt><dd>{n.changed}</dd></div>
          <div><dt>Échecs</dt><dd className={n.failed + n.unreachable ? 'bad' : ''}>{n.failed + n.unreachable}</dd></div><div><dt>Ignorées</dt><dd>{n.skipped}</dd></div>
        </dl>
      </section>

      <div className="split">
        <section className="card">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'steps'} onClick={() => setTab('steps')}>Étapes</button>
            <button role="tab" aria-selected={tab === 'log'} onClick={() => setTab('log')}>Journal brut</button>
          </div>
          <div hidden={tab !== 'steps'}>
            {events.length ? <Steps run={{ ...run, status: st }} m={m} live={live} now={now} />
              : live ? <p className="loading"><Spinner /> En attente des premières étapes…</p>
              : <Empty text="Cette exécution date d’avant le suivi par étapes : son journal brut reste complet." />}
          </div>
          <pre className="log" ref={pre} hidden={tab !== 'log'} tabIndex={0} aria-label="Journal d’exécution" />
        </section>
        <aside className="stack">
          <section className="card"><CardHead title="Résumé" />
            <dl className="kv"><dt>Début</dt><dd>{fmt(run.started_at)}</dd><dt>Durée</dt><dd>{live ? 'en cours' : dur(run.started_at, run.ended_at)}</dd>
              <dt>Options</dt><dd>{opts.length ? <div className="chips">{opts.map(x => <span key={x} className="chip">{x}</span>)}</div> : '—'}</dd></dl>
          </section>
          <section className="card flush"><CardHead title="Hôtes" />
            <div className="rows" style={{ '--cols': 'minmax(0,1fr) auto' } as React.CSSProperties}>
              {run.targets.map(t => <a key={t.host_id} className="row" href={`#/hotes/${t.host_id}`}><strong>{t.name}</strong><Status s={live ? 'running' : t.status} /></a>)}
            </div>
          </section>
          {run.vars?.trim() && <details className="card fold"><summary>Variables locales utilisées</summary><pre className="code">{run.vars}</pre></details>}
        </aside>
      </div>
    </>
  );
}
