import { fmt, plural, shortName } from '../api.ts';
import { RunRows } from './runs.tsx';
import { CardHead, Empty, Header, Pad, RUN_ST, Status, hostRuns, useApp } from '../ui.tsx';

export const envState = (S: { env: string[]; shell_env: string[] }, n: string) => S.env.includes(n) ? 'set' : S.shell_env.includes(n) ? 'shell' : 'missing';

/** Frise : exécutions des 30 derniers jours, empilées par statut. */
function Timeline() {
  const { S } = useApp();
  if (!S.runs.length) return null;
  const DAYS = 30, now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const cols = Array.from({ length: DAYS }, (_, i) => ({ date: new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS - 1 - i)), ok: 0, err: 0, off: 0, run: 0 }));
  for (const r of S.runs) {
    const d = new Date(r.started_at);
    const col = cols[DAYS - 1 - Math.round((today.getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 864e5)];
    const tone = RUN_ST[r.status]?.[1];
    if (col) col[tone === 'ok' || tone === 'err' || tone === 'run' ? tone : 'off']++;
  }
  const sum = (c: typeof cols[0]) => c.ok + c.err + c.off + c.run;
  const total = cols.reduce((n, c) => n + sum(c), 0), fails = cols.reduce((n, c) => n + c.err, 0), max = Math.max(1, ...cols.map(sum));
  const day = (d: Date) => d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  const summary = total ? `${plural(total, 'exécution')}${fails ? `, dont ${plural(fails, 'échec')}` : ''}` : 'Aucune exécution';
  const KEY = [['ok', 'Réussi'], ['err', 'Échec ou injoignable'], ['run', 'En cours'], ['off', 'Annulé ou interrompu']] as const;
  return (
    <section className="card">
      <CardHead title="Déploiements des 30 derniers jours"><span className="mono-s">{summary}</span></CardHead>
      <div className="tl" role="img" aria-label={`${summary} sur 30 jours`}>
        {cols.map(c => (
          <span key={c.date.getTime()} className="tl-day" title={`${day(c.date)} : ${sum(c) ? plural(sum(c), 'exécution') : 'aucune exécution'}${c.err ? `, ${plural(c.err, 'échec')}` : ''}`}>
            {sum(c) > 0 && <span className="tl-bar" style={{ height: `${Math.round(sum(c) / max * 100)}%` }}>
              {(['run', 'err', 'off', 'ok'] as const).filter(k => c[k]).map(k => <i key={k} className={k} style={{ flexGrow: c[k] }} />)}
            </span>}
          </span>
        ))}
      </div>
      <div className="tl-axis mono-s" aria-hidden="true"><span>{day(cols[0].date)}</span><span>{day(cols[15].date)}</span><span>aujourd’hui</span></div>
      <ul className="tl-key">{KEY.map(([k, l]) => <li key={k}><i className={k} />{l}</li>)}</ul>
    </section>
  );
}

export function Dashboard() {
  const { S } = useApp();
  const running = S.runs.filter(r => r.status === 'running');
  const missing = [...new Set(S.projects.flatMap(p => p.env))].filter(n => envState(S, n) === 'missing');
  const tiles: [string, number, string, boolean?][] = [['Projets', S.projects.length, 'projets'], ['Hôtes', S.hosts.length, 'hotes'],
    ['En cours', running.length, 'executions', running.length > 0], ['Exécutions', S.run_count, 'executions']];
  return (
    <>
      <Header title="Tableau de bord"><a className="btn" href="#/projets">Nouveau déploiement</a></Header>
      {!S.ansible && <div className="alert err"><Status s="failed" /><p>Ansible est introuvable sur le serveur : les déploiements échoueront. Installe le paquet <code>ansible-core</code>.</p></div>}
      {!S.sources.length && <div className="alert"><p>Commence par indiquer où sont tes playbooks</p><a className="btn sm" href="#/sources">Ajouter une source</a></div>}
      {missing.length > 0 && (
        <div className="alert warn"><span className="st warn">À définir</span>
          <p>{missing.length > 1 ? `${missing.length} variables d’environnement lues par tes playbooks ne sont pas définies` : 'Une variable d’environnement lue par tes playbooks n’est pas définie'} : {missing.map((n, i) => <span key={n}>{i > 0 && ', '}<code>{n}</code></span>)}</p>
          <a className="btn sm ghost" href="#/environnement">Définir</a></div>
      )}
      {S.sources.filter(s => s.error).map(s => <div key={s.id} className="alert err"><Status s="failed" /><p>Source <strong>{s.name}</strong> : {s.error}</p><a className="btn sm ghost" href="#/sources">Voir</a></div>)}
      <div className="stats">{tiles.map(([label, n, page, live]) => <a key={label} className={`stat${live ? ' live' : ''}`} href={`#/${page}`}><span>{label}</span><b>{n}</b></a>)}</div>
      <Timeline />
      <div className="cols">
        <section className="card flush"><CardHead title="Dernières exécutions"><a className="link" href="#/executions">Tout voir</a></CardHead><RunRows runs={S.runs.slice(0, 8)} /></section>
        <section className="card flush"><CardHead title="Hôtes"><a className="link" href="#/hotes">Gérer</a></CardHead>
          {S.hosts.length ? <div className="rows" style={{ '--cols': 'minmax(0,1fr) auto' } as React.CSSProperties}>{S.hosts.map(h => {
            const last = hostRuns(S, h.id)[0];
            return <a key={h.id} className="row" href={`#/hotes/${h.id}`}><span><strong>{h.name}</strong><small>{last ? `${shortName(last.project)} · ${fmt(last.started_at)}` : 'Jamais déployé'}</small></span>{last && <Status s={last.hstatus} />}</a>;
          })}</div> : <Pad><Empty text="Aucun hôte"><a className="btn sm ghost" href="#/hotes/nouveau">Ajouter un hôte</a></Empty></Pad>}
        </section>
      </div>
    </>
  );
}
