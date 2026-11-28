import { useEffect, useState } from 'react';
import { api, errMsg, family, fmt, plural, type Project, type ProjectDetail, type Run } from '../api.ts';
import { envState } from './dashboard.tsx';
import { Act, CONN_ST, CardHead, ENV_ST, Empty, Field, Header, NotFound, Pad, Spinner, Status, md, projName, useApp } from '../ui.tsx';

export function ProjectsView() {
  const { S } = useApp();
  const [q, setQ] = useState('');
  if (!S.sources.length) {
    return <><Header title="Projets" /><section className="card"><Empty text="Aucune source configurée : indique à OpenOps où sont tes playbooks"><a className="btn" href="#/sources">Ajouter une source</a></Empty></section></>;
  }
  const t = q.trim().toLowerCase();
  const card = (p: Project) => {
    const last = S.runs.find(r => r.project_id === p.id);
    return (
      <a key={p.id} className="pcard" href={`#/projets/${p.id}`}>
        <p className="eyebrow">{family(p) || S.sources.find(s => s.id === p.source_id)?.name}</p>
        <h3>{projName(S, p)}</h3>
        <p>{(p.playbooks.find(x => x.file === 'playbook.yml') || p.playbooks[0])?.title}</p>
        <div className="chips">{p.playbooks.map(x => <span key={x.file} className="chip">{x.file}</span>)}</div>
        <div className="pcard-f">{last ? <><Status s={last.status} /><span className="faint">{fmt(last.started_at)}</span></> : <span className="faint">Jamais lancé</span>}</div>
      </a>
    );
  };
  return (
    <>
      <Header title="Projets" sub="Un projet est un dossier qui contient un ou plusieurs playbooks. Choisis-en un pour le paramétrer et le déployer.">
        <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Filtrer les projets" aria-label="Filtrer les projets" />
      </Header>
      {S.sources.map(s => {
        const list = S.projects.filter(p => p.source_id === s.id && (!t || `${p.path} ${p.playbooks.map(x => x.title).join(' ')}`.toLowerCase().includes(t)));
        return (
          <section key={s.id} className="block">
            <div className="block-h"><h2>{s.name}</h2><span className="mono-s">{plural(list.length, 'projet')}{s.commit_sha ? ` · ${s.commit_sha}` : ''}{s.dirty ? ' · modifications locales' : ''}</span></div>
            {list.length ? <div className="pgrid">{list.map(card)}</div> : <section className="card"><Empty text={t ? 'Aucun projet ne correspond au filtre' : 'Aucun playbook détecté dans cette source'} /></section>}
          </section>
        );
      })}
    </>
  );
}

// ---------- Déploiement en étapes ----------

interface W { playbook: string; hosts: number[]; vars: string; tags: string[]; more: string; check: boolean; diff: boolean; galaxy: boolean; verbosity: number; ssh: string; become: string }
const STEPS = ['Playbook', 'Hôtes', 'Variables', 'Options', 'Vérification'];
const TAG = /^[\w.-]+$/;

const allTags = (w: W) => [...new Set([...w.tags, ...w.more.split(',').map(s => s.trim()).filter(Boolean)])];

/** Ce qu'OpenOps lancera, pour relecture avant validation (chemins de la copie de travail abrégés). */
function command(w: W, names: string[]) {
  const tags = allTags(w);
  const pb = ['ansible-playbook -i inventory.json', `--limit ${names.join(',') || '…'}`, tags.length && `--tags ${tags.join(',')}`,
    w.check && '--check', w.diff && '--diff', w.verbosity > 0 && `-${'v'.repeat(w.verbosity)}`, (w.ssh || w.become) && '-e @secrets.json', w.playbook].filter(Boolean).join(' \\\n    ');
  return (w.galaxy ? 'ansible-galaxy install -r requirements.yml\n' : '') + pb;
}

export function Deploy({ id, rid }: { id: number; rid?: number }) {
  const { S, reload, toast } = useApp();
  const p = S.projects.find(x => x.id === id);
  const [info, setInfo] = useState<ProjectDetail | null>(null);
  const [prev, setPrev] = useState<Run | null>(null);
  const [w, setW] = useState<W | null>(null);
  const [step, setStep] = useState(0);
  const [seen, setSeen] = useState(0);
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (!p) return;
    Promise.all([api<ProjectDetail>(`/api/projects/${p.id}`), rid ? api<Run>(`/api/runs/${rid}`).catch(() => null) : null]).then(([info, prev]) => {
      const o = prev?.options;
      setInfo(info);
      setPrev(prev);
      setW({
        playbook: prev?.playbook || (p.playbooks.find(x => x.file === 'playbook.yml') || p.playbooks[0]).file,
        hosts: prev?.targets.map(t => t.host_id).filter(h => S.hosts.some(x => x.id === h)) || [], vars: p.vars, tags: o?.tags || [], more: '',
        check: !!o?.check, diff: !!o?.diff, galaxy: !!o?.galaxy && info.requirements, verbosity: o?.verbosity || 0, ssh: '', become: '',
      });
      if (prev) setSeen(4); // relance : tout est déjà rempli
    }, e => toast(errMsg(e), true));
  }, [id, rid]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p) return <NotFound />;
  if (!info || !w) return <p className="loading"><Spinner /> Lecture du projet…</p>;

  const set = (patch: Partial<W>) => setW({ ...w, ...patch });
  const src = S.sources.find(s => s.id === p.source_id);
  const chosen = S.hosts.filter(h => w.hosts.includes(h.id));
  const history = S.runs.filter(r => r.project_id === p.id);
  const toImport = info.inventory.filter(h => !S.hosts.some(x => x.name === h.name));
  const missingEnv = p.env.filter(n => envState(S, n) === 'missing');
  const tags = [...new Set([...p.tags, ...w.tags])];
  const valid = [!!w.playbook, chosen.length > 0, true, allTags(w).every(t => TAG.test(t)), true];
  const go = (i: number) => { setStep(i); setSeen(Math.max(seen, i)); };
  const toggle = (list: number[], v: number) => list.includes(v) ? list.filter(x => x !== v) : [...list, v];
  const pbTitle = p.playbooks.find(x => x.file === w.playbook)?.title;

  async function launch() {
    if (!w) return;
    if (!w.check && !confirm(`Lancer ${w.playbook} sur ${chosen.map(h => h.name).join(', ')} ? Les changements seront appliqués.`)) return;
    setLaunching(true);
    try {
      const { id: runId } = await api<{ id: number }>('/api/runs', {
        project_id: p!.id, playbook: w.playbook, host_ids: w.hosts, vars: w.vars, tags: allTags(w), check: w.check, diff: w.diff,
        galaxy: w.galaxy, verbosity: w.verbosity, ssh_password: w.ssh, become_password: w.become,
      });
      await reload();
      location.hash = `#/executions/${runId}`;
    } catch (e) { toast(errMsg(e), true); setLaunching(false); }
  }

  const warnings = [
    !S.ansible && 'Ansible est introuvable sur le serveur : le lancement échouera.',
    missingEnv.length > 0 && `Variables d’environnement non définies : ${missingEnv.join(', ')}.`,
    ...chosen.filter(h => h.check_status && h.check_status !== 'ok').map(h => `${h.name} : dernier test de connexion « ${CONN_ST[h.check_status!][0]} ».`),
    w.galaxy && 'Les collections sont téléchargées depuis Ansible Galaxy : le serveur doit avoir accès à Internet.',
  ].filter(Boolean) as string[];

  const body = [
    // 1. Playbook
    <section className="card" key="pb" role="radiogroup" aria-label="Playbook">
      <CardHead title="Quel playbook ?"><span className="faint">{plural(p.playbooks.length, 'playbook')}</span></CardHead>
      <div className="list">{p.playbooks.map(x => (
        <label key={x.file} className="opt"><input type="radio" name="playbook" checked={x.file === w.playbook} onChange={() => set({ playbook: x.file })} />
          <span><strong>{x.file}</strong><small>{x.title || 'Sans nom'}</small></span></label>
      ))}</div>
    </section>,
    // 2. Hôtes
    <section className="card" key="hosts">
      <CardHead title="Sur quels hôtes ?">
        <span className="actions">
          {S.hosts.length > 1 && <button type="button" className="link-btn" onClick={() => set({ hosts: w.hosts.length === S.hosts.length ? [] : S.hosts.map(h => h.id) })}>{w.hosts.length === S.hosts.length ? 'Tout décocher' : 'Tout cocher'}</button>}
          <a className="link" href="#/hotes/nouveau">Ajouter</a>
        </span>
      </CardHead>
      {toImport.length > 0 && (
        <div className="alert"><p>{toImport.length > 1 ? `${toImport.length} hôtes de inventory.ini ne sont pas encore dans OpenOps` : 'Un hôte de inventory.ini n’est pas encore dans OpenOps'} : {toImport.map(h => h.name).join(', ')}</p>
          <Act busyLabel="Import…" onClick={async () => { const r = await api<{ created: string[] }>(`/api/projects/${p.id}/import`, {}); toast(`${plural(r.created.length, 'hôte')} importé${r.created.length > 1 ? 's' : ''}`); await reload(); }}>Importer</Act></div>
      )}
      {S.hosts.length ? <div className="list">{S.hosts.map(h => {
        const t = history.find(r => r.targets.some(t => t.host_id === h.id))?.targets.find(t => t.host_id === h.id);
        return (
          <div key={h.id} className="check">
            <input type="checkbox" id={`h${h.id}`} checked={w.hosts.includes(h.id)} onChange={() => set({ hosts: toggle(w.hosts, h.id) })} />
            <label htmlFor={`h${h.id}`}><strong>{h.name}</strong>
              <small>{h.address}:{h.port}{h.groups ? ` · ${h.groups.replaceAll(',', ', ')}` : ''}{h.check_info.os ? ` · ${h.check_info.os}` : ''}{t ? ' · dernier passage de ce projet :' : ''}</small></label>
            {t && <Status s={t.status} />}
            {h.check_status && <Status s={h.check_status} map={CONN_ST} />}
            <Act busyLabel="Test…" onClick={async () => {
              const r = await api<{ status: string; os?: string; msg?: string }>(`/api/hosts/${h.id}/test`, {});
              toast(r.status === 'ok' ? `${h.name} joignable · ${r.os}` : `${h.name} : ${CONN_ST[r.status][0]} : ${r.msg}`, r.status !== 'ok');
              await reload();
            }}>Tester</Act>
          </div>
        );
      })}</div> : <Empty text="Aucun hôte dans OpenOps."><a className="btn sm ghost" href="#/hotes/nouveau">Ajouter un hôte</a></Empty>}
    </section>,
    // 3. Variables
    <section className="card" key="vars">
      <CardHead title="Variables locales"><span className="mono-s">group_vars/all/90-local.yml</span></CardHead>
      <textarea className="tall" value={w.vars} onChange={e => set({ vars: e.target.value })} wrap="off" spellCheck={false} aria-label="Variables locales, en YAML" aria-describedby="vars-hint" />
      <p className="hint" id="vars-hint">Valeurs propres à ce déploiement (utilisateur, ports, jetons). Écrites dans une copie du projet au lancement : ta source n’est jamais modifiée. Les variables d’un hôte restent prioritaires.</p>
      <div className="actions" style={{ marginTop: 16 }}>
        <Act busyLabel="Enregistrement…" onClick={async () => { await api(`/api/projects/${p.id}/vars`, { vars: w.vars }); await reload(); toast('Variables locales enregistrées'); }}>Enregistrer</Act>
        {info.template && <button type="button" className="btn sm ghost" onClick={() => confirm('Remplacer le contenu par le modèle du projet ?') && set({ vars: info.template })}>Repartir du modèle</button>}
      </div>
      {p.env.length > 0 && (
        <div className="env-box"><p className="label">Variables d’environnement lues par ce projet</p>
          <dl className="kv">{p.env.map(n => <div key={n} className="kv-row"><dt><code>{n}</code></dt><dd><Status s={envState(S, n)} map={ENV_ST} /></dd></div>)}</dl>
          {missingEnv.length > 0 && <a className="btn sm ghost" href="#/environnement" style={{ marginTop: 12 }}>Définir les manquantes</a>}
        </div>
      )}
    </section>,
    // 4. Options
    <section className="card" key="opts">
      <CardHead title="Options" />
      {tags.length > 0 && <>
        <p className="label" id="t-tags">Tags</p>
        <div className="chips" role="group" aria-labelledby="t-tags" style={{ margin: '8px 0 16px' }}>{tags.map(t => (
          <label key={t} className="toggle"><input type="checkbox" checked={w.tags.includes(t)} onChange={() => set({ tags: w.tags.includes(t) ? w.tags.filter(x => x !== t) : [...w.tags, t] })} /><span>{t}</span></label>
        ))}</div>
      </>}
      <Field id="more-tags" label={tags.length ? 'Autres tags' : 'Tags'} hint="Sans tag sélectionné, tout le playbook est joué">
        <input id="more-tags" value={w.more} onChange={e => set({ more: e.target.value })} placeholder="tag1,tag2" autoComplete="off" aria-describedby="more-tags-hint" aria-invalid={!valid[3]} />
      </Field>
      <div className="checks">
        <label className="check"><input type="checkbox" checked={w.check} onChange={e => set({ check: e.target.checked })} /><span><strong>Mode test</strong><small>--check : simule sans rien modifier</small></span></label>
        <label className="check"><input type="checkbox" checked={w.diff} onChange={e => set({ diff: e.target.checked })} /><span><strong>Différences</strong><small>--diff : montre ce qui change</small></span></label>
        {info.requirements && <label className="check"><input type="checkbox" checked={w.galaxy} onChange={e => set({ galaxy: e.target.checked })} /><span><strong>Collections</strong><small>installe requirements.yml avant</small></span></label>}
      </div>
      <Field id="verbosity" label="Verbosité">
        <select id="verbosity" value={w.verbosity} onChange={e => set({ verbosity: Number(e.target.value) })}>{['Normale', '-v', '-vv', '-vvv', '-vvvv'].map((l, i) => <option key={i} value={i}>{l}</option>)}</select>
      </Field>
      <details className="sub"><summary>Premier lancement : mots de passe</summary>
        <div className="grid2">
          <Field id="ssh-pass" label="Mot de passe SSH"><input id="ssh-pass" type="password" value={w.ssh} onChange={e => set({ ssh: e.target.value })} autoComplete="off" /></Field>
          <Field id="become-pass" label="Mot de passe sudo"><input id="become-pass" type="password" value={w.become} onChange={e => set({ become: e.target.value })} autoComplete="off" /></Field>
        </div>
        <p className="hint">Équivalent de --ask-pass et --ask-become-pass, tant que la clé d’OpenOps n’est pas autorisée sur l’hôte. Utilisés pour ce lancement uniquement, jamais enregistrés.</p>
      </details>
    </section>,
    // 5. Vérification
    <section className="card" key="review">
      <CardHead title="Vérification">{w.check ? <span className="st info">Mode test</span> : <span className="st warn">Changements réels</span>}</CardHead>
      <dl className="kv review">
        <dt>Playbook</dt><dd><strong>{w.playbook}</strong>{pbTitle && <span className="faint"> · {pbTitle}</span>} <button type="button" className="link-btn" onClick={() => go(0)}>Modifier</button></dd>
        <dt>Hôtes</dt><dd>{chosen.map(h => h.name).join(', ') || '—'} <button type="button" className="link-btn" onClick={() => go(1)}>Modifier</button></dd>
        <dt>Variables</dt><dd>{w.vars.trim() ? plural(w.vars.trim().split('\n').length, 'ligne') : 'aucune'} <button type="button" className="link-btn" onClick={() => go(2)}>Modifier</button></dd>
        <dt>Tags</dt><dd>{allTags(w).join(', ') || 'tout le playbook'} <button type="button" className="link-btn" onClick={() => go(3)}>Modifier</button></dd>
        <dt>Source</dt><dd className="mono-s">{src?.name} @ {src?.commit_sha || '—'}{src?.dirty ? ' · modifications locales' : ''}</dd>
      </dl>
      {warnings.map(m => <div key={m} className="alert warn compact"><span className="st warn">Attention</span><p>{m}</p></div>)}
      <p className="label" style={{ margin: '16px 0 8px' }}>Commande</p>
      <pre className="code">{command(w, chosen.map(h => h.name))}</pre>
    </section>,
  ];

  return (
    <>
      <Header eyebrow={<><a href="#/projets">Projets</a> / {src?.name}{family(p) ? ` / ${family(p)}` : ''}</>} title={projName(S, p)} sub={pbTitle}>
        {prev && <span className="chip">Repris de l’exécution #{prev.id}</span>}
      </Header>
      <div className="split">
        <form className="stack" onSubmit={e => { e.preventDefault(); if (!valid[step]) return; if (step < 4) go(step + 1); else launch(); }}>
          <nav className="wizard" aria-label="Étapes du déploiement">
            {STEPS.map((label, i) => (
              <button key={label} type="button" onClick={() => go(i)} aria-current={i === step ? 'step' : undefined}
                className={i !== step && i <= seen ? (valid[i] ? 'done' : 'bad') : ''}>
                <span className="n">{i !== step && i <= seen && valid[i] ? '✓' : i + 1}</span><span className="wl">{label}</span>
              </button>
            ))}
          </nav>
          <div className="wizard-body" key={step}>{body[step]}</div>
          <div className="submit-bar">
            <span className="faint">{step < 4 ? `Étape ${step + 1} sur 5${!valid[step] ? ` · ${step === 1 ? 'coche au moins un hôte' : 'tag invalide'}` : ''}` : 'Le suivi s’affiche en direct, étape par étape'}</span>
            <span className="actions">
              {step > 0 && <button type="button" className="btn ghost-dark" onClick={() => go(step - 1)}>Précédent</button>}
              {step < 4 ? <button className="btn" type="submit" disabled={!valid[step]}>Suivant</button>
                : <button className="btn" type="submit" disabled={launching || !valid.every(Boolean)} aria-busy={launching}>{launching ? 'Lancement…' : w.check ? 'Lancer en mode test' : 'Lancer le déploiement'}</button>}
            </span>
          </div>
        </form>
        <aside className="stack">
          <section className="card"><CardHead title="Projet" />
            <dl className="kv"><dt>Dossier</dt><dd className="mono-s">{info.dir}</dd><dt>Commit</dt><dd className="mono-s">{src?.commit_sha || '—'}{src?.dirty ? ' · modifié' : ''}</dd>
              <dt>Collections</dt><dd>{info.requirements ? 'requirements.yml' : 'aucune'}</dd></dl>
          </section>
          <section className="card flush"><CardHead title="Historique"><span className="faint">{plural(history.length, 'exécution')}</span></CardHead>
            {history.length ? <div className="rows" style={{ '--cols': 'minmax(0,1fr) auto' } as React.CSSProperties}>{history.slice(0, 6).map(r => (
              <a key={r.id} className="row" href={`#/executions/${r.id}`}><span><strong>{r.playbook} · {r.targets.map(t => t.name).join(', ')}</strong><small>#{r.id} · {fmt(r.started_at)}</small></span><Status s={r.status} /></a>
            ))}</div> : <Pad><Empty text="Jamais lancé" /></Pad>}
          </section>
          {info.readme && <details className="card fold"><summary>README</summary><div className="md" dangerouslySetInnerHTML={{ __html: md(info.readme) }} /></details>}
          {info.defaults.map(f => <details key={f.path} className="card fold"><summary>{f.path}</summary><pre className="code">{f.text}</pre></details>)}
        </aside>
      </div>
    </>
  );
}
