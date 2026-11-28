import { useEffect, useRef, useState } from 'react';
import { api, errMsg, family, fmt, plural, type Activity, type Project } from '../api.ts';
import { envState } from './dashboard.tsx';
import { Act, CardHead, ENV_ST, Empty, Field, Form, Header, Pad, Spinner, Status, projName, useApp } from '../ui.tsx';

export function EnvView() {
  const { S, reload, toast } = useApp();
  const name = useRef<HTMLInputElement>(null), value = useRef<HTMLInputElement>(null);
  const used: Record<string, Project[]> = {};
  for (const p of S.projects) for (const n of p.env) (used[n] ||= []).push(p);
  const names = [...new Set([...S.env, ...Object.keys(used)])].sort();
  return (
    <>
      <Header title="Environnement" sub="Variables d’environnement passées à ansible-playbook : tes playbooks les lisent avec lookup('env'). Les valeurs restent sur le serveur, l’interface ne les affiche jamais." />
      <div className="split">
        <div className="stack">
          <section className="card flush">{names.length ? (
            <div className="rows" style={{ '--cols': 'minmax(0,1fr) 180px minmax(0,1fr) auto' } as React.CSSProperties}>
              <div className="row-h"><span>Nom</span><span>État</span><span>Lue par</span><span /></div>
              {names.map(n => (
                <div key={n} className="row"><code>{n}</code><Status s={envState(S, n)} map={ENV_ST} />
                  <span>{used[n] ? <><strong>{plural(used[n].length, 'projet')}</strong><small>{[...new Set(used[n].map(p => family(p) || projName(S, p)))].join(', ')}</small></> : <span className="faint">aucun projet</span>}</span>
                  <span className="row-actions">
                    <button type="button" className="btn sm ghost" onClick={() => { name.current!.value = n; value.current!.value = ''; value.current!.focus(); }}>{S.env.includes(n) ? 'Remplacer' : 'Définir'}</button>
                    {S.env.includes(n) && <Act className="btn sm danger" onClick={async () => {
                      if (!confirm(`Supprimer ${n} ?`)) return;
                      await api(`/api/env/${n}`, {}, 'DELETE');
                      toast(`${n} supprimée`);
                      await reload();
                    }}>Supprimer</Act>}
                  </span>
                </div>
              ))}
            </div>
          ) : <Pad><Empty text="Aucune variable lue par tes playbooks, et aucune enregistrée" /></Pad>}</section>
          <ServerCard />
        </div>
        <Form onSubmit={async fd => {
          await api('/api/env', { name: fd.get('name'), value: fd.get('value') });
          toast(`${fd.get('name')} enregistrée`);
          value.current!.value = '';
          await reload();
        }}>
          <CardHead title="Définir une variable" />
          <Field id="e-name" label="Nom"><input id="e-name" ref={name} name="name" required placeholder="NEXTDNS_ID" autoComplete="off" spellCheck={false} /></Field>
          <Field id="e-value" label="Valeur" hint="Remplace la valeur éventuelle du shell qui a lancé OpenOps"><input id="e-value" ref={value} name="value" type="password" required autoComplete="off" spellCheck={false} aria-describedby="e-value-hint" /></Field>
          <button className="btn" type="submit">Enregistrer</button>
        </Form>
      </div>
    </>
  );
}

/** Ce qu'il faut pour qu'un hôte accepte OpenOps : Ansible sur le serveur, la clé publique sur l'hôte. */
function ServerCard() {
  const { S, toast } = useApp();
  return (
    <section className="card"><CardHead title="Serveur OpenOps"><span className="mono-s">v{S.version}</span></CardHead>
      <dl className="kv">
        <dt>Ansible</dt><dd>{S.ansible ? <span className="mono-s">{S.ansible}</span> : <Status s="failed" />}</dd>
        <dt>Clé SSH</dt><dd>{S.ssh_key ? <span className="faint">publique, à autoriser sur chaque hôte</span> : <span className="faint">aucune clé dans ~/.ssh de l’utilisateur du serveur</span>}</dd>
      </dl>
      {S.ssh_key && <>
        <pre className="code key">{S.ssh_key}</pre>
        <div className="actions" style={{ marginTop: 12 }}>
          <Act onClick={async () => { await navigator.clipboard.writeText(S.ssh_key); toast('Clé copiée'); }}>Copier la clé</Act>
        </div>
        <p className="hint" style={{ marginTop: 12 }}>Sur l’hôte, ajoute-la à <code>~/.ssh/authorized_keys</code> de l’utilisateur de déploiement, ou lance un premier déploiement avec le mot de passe SSH (étape Options).</p>
      </>}
    </section>
  );
}

export function SourcesView() {
  const { S, reload, toast } = useApp();
  const [kind, setKind] = useState<'local' | 'git'>('local');
  return (
    <>
      <Header title="Sources" sub="Où OpenOps lit tes playbooks : un dossier local, lu sans jamais être modifié, ou un dépôt Git GitHub ou Forgejo, public ou privé" />
      <div className="split">
        <div className="stack">
          {S.sources.length ? S.sources.map(s => (
            <article key={s.id} className="card">
              <div className="card-h"><div><p className="eyebrow" style={{ marginBottom: 4 }}>{s.kind === 'local' ? 'Dossier local' : 'Dépôt Git'}</p><h2>{s.name}</h2></div>
                <div className="actions">
                  <Act busyLabel={s.kind === 'local' ? 'Lecture…' : 'Synchronisation…'} onClick={async () => {
                    try { await api(`/api/sources/${s.id}/sync`, {}); toast('Source relue'); } finally { await reload(); }
                  }}>{s.kind === 'local' ? 'Relire' : 'Synchroniser'}</Act>
                  <Act className="btn sm danger" onClick={async () => {
                    if (!confirm(s.kind === 'local' ? 'Retirer cette source d’OpenOps ? Le dossier n’est pas touché.' : 'Retirer cette source ? Le clone local est supprimé, le dépôt distant n’est pas touché.')) return;
                    await api(`/api/sources/${s.id}`, {}, 'DELETE');
                    toast('Source retirée');
                    await reload();
                  }}>Retirer</Act>
                </div>
              </div>
              <p className="mono-s" style={{ margin: '0 0 16px' }}>{s.location}</p>
              <dl className="kv">
                {s.kind === 'git' && <><dt>Branche</dt><dd>{s.branch || 'par défaut'}{s.has_token ? ' · jeton enregistré' : ''}</dd></>}
                <dt>Commit</dt><dd className="mono-s">{s.commit_sha || '—'}{s.dirty ? ' · modifications locales non commitées' : ''}</dd>
                <dt>Projets</dt><dd>{S.projects.filter(p => p.source_id === s.id).length}</dd><dt>Lu le</dt><dd>{fmt(s.synced_at)}</dd>
              </dl>
              {s.error && <div className="alert err" style={{ margin: '16px 0 0' }}><Status s="failed" /><p>{s.error}</p></div>}
            </article>
          )) : <section className="card"><Empty text="Aucune source pour l’instant" /></section>}
        </div>
        <Form onSubmit={async fd => {
          await api('/api/sources', { name: fd.get('name'), kind, location: kind === 'local' ? fd.get('path') : fd.get('url'), branch: fd.get('branch') || '', token: fd.get('token') || '' });
          toast('Source ajoutée');
          await reload();
          location.hash = '#/projets';
        }}>
          <CardHead title="Ajouter une source" />
          <div className="seg" role="radiogroup" aria-label="Type de source">
            {(['local', 'git'] as const).map(k => <label key={k}><input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} /><span>{k === 'local' ? 'Dossier local' : 'Dépôt Git'}</span></label>)}
          </div>
          <Field id="s-name" label="Nom"><input id="s-name" name="name" required placeholder="playbooks" autoComplete="off" /></Field>
          {kind === 'local' ? (
            <Field id="s-path" label="Chemin du dossier" hint="Chemin absolu sur le serveur, lisible par l’utilisateur d’OpenOps"><input id="s-path" name="path" required placeholder="/srv/playbooks" autoComplete="off" spellCheck={false} aria-describedby="s-path-hint" /></Field>
          ) : <>
            <Field id="s-url" label="URL du dépôt" hint="HTTPS (GitHub, Forgejo) ou SSH (git@github.com:moi/playbooks.git, avec la clé d’OpenOps)"><input id="s-url" name="url" required placeholder="https://github.com/moi/playbooks.git" autoComplete="off" spellCheck={false} aria-describedby="s-url-hint" /></Field>
            <Field id="s-branch" label="Branche" hint="Vide : branche par défaut"><input id="s-branch" name="branch" placeholder="main" autoComplete="off" spellCheck={false} aria-describedby="s-branch-hint" /></Field>
            <Field id="s-token" label="Jeton d’accès" hint="Dépôt privé en HTTPS. GitHub : jeton fin en lecture « Contents ». Forgejo : portée read:repository."><input id="s-token" name="token" type="password" autoComplete="off" aria-describedby="s-token-hint" /></Field>
          </>}
          <button className="btn" type="submit">Ajouter</button>
          <p className="hint form-busy-hint">Clone ou lecture en cours, ça peut prendre un moment…</p>
        </Form>
      </div>
    </>
  );
}

const LEVEL: Record<string, [string, string]> = { info: ['Info', 'off'], warn: ['Attention', 'warn'], error: ['Erreur', 'err'] };

export function ActivityView() {
  const { toast } = useApp();
  const [rows, setRows] = useState<Activity[] | null>(null);
  const [q, setQ] = useState(''), [level, setLevel] = useState('');
  useEffect(() => {
    let stop = false;
    const load = () => api<Activity[]>('/api/activity').then(r => !stop && setRows(r), e => toast(errMsg(e), true));
    load();
    const t = setInterval(load, 5000);
    return () => { stop = true; clearInterval(t); };
  }, [toast]);
  const t = q.trim().toLowerCase();
  const shown = (rows || []).filter(r => (!level || r.level === level) && (!t || r.msg.toLowerCase().includes(t)));
  return (
    <>
      <Header title="Activité" sub="Journal du serveur : sources lues, hôtes testés, déploiements lancés et terminés, erreurs. Aussi envoyé sur la sortie d’erreur (journalctl -u openops).">
        <select value={level} onChange={e => setLevel(e.target.value)} aria-label="Filtrer par niveau"><option value="">Tous les niveaux</option>{Object.entries(LEVEL).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
        <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Rechercher" aria-label="Rechercher dans l’activité" />
      </Header>
      <section className="card flush">{!rows ? <Pad><p className="loading"><Spinner /> Chargement…</p></Pad> : shown.length ? (
        <div className="rows" style={{ '--cols': '150px 110px minmax(0,1fr)' } as React.CSSProperties}>
          <div className="row-h"><span>Date</span><span>Niveau</span><span>Message</span></div>
          {shown.map(r => <div key={r.id} className="row"><span className="muted">{fmt(r.at)}</span><Status s={r.level} map={LEVEL} /><span className="act-msg">{r.msg}</span></div>)}
        </div>
      ) : <Pad><Empty text="Rien à afficher" /></Pad>}</section>
    </>
  );
}
