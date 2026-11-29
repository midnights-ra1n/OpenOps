import { useState } from 'react';
import { api, type Host, fmt, plural, shortName } from '../api.ts';
import { Act, CONN_ST, CardHead, Empty, Field, Form, Header, NotFound, Pad, Status, hostRuns, runTags, useApp } from '../ui.tsx';

/** Clé collée dans l'interface, rangée par le serveur sous data/keys/host-<id>. */
const pastedKey = (h?: Host) => !!h && h.key_file.endsWith(`/keys/host-${h.id}`);

export function HostsView() {
  const { S } = useApp();
  const add = <a className="btn" href="#/hotes/nouveau">Ajouter un hôte</a>;
  if (!S.hosts.length) {
    return <><Header title="Hôtes">{add}</Header><section className="card"><Empty text="Aucun hôte pour l’instant. Ajoute-en un, ou importe ceux d’un inventory.ini à l’étape « Hôtes » d’un déploiement." /></section></>;
  }
  return (
    <>
      <Header title="Hôtes" sub="Tes machines, leur état de connexion et ce qui y a été déployé">{add}</Header>
      <section className="card flush"><div className="rows" style={{ '--cols': 'minmax(0,1.1fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1.3fr) 140px' } as React.CSSProperties}>
        <div className="row-h"><span>Hôte</span><span>Adresse</span><span>Système</span><span>Dernier déploiement</span><span>Connexion</span></div>
        {S.hosts.map(h => {
          const last = hostRuns(S, h.id)[0];
          return (
            <a key={h.id} className="row" href={`#/hotes/${h.id}`}>
              <span><strong>{h.name}</strong><small>{h.groups.replaceAll(',', ', ') || 'sans groupe'}</small></span>
              <span className="mono-s">{h.address}:{h.port}</span>
              <span className="muted">{h.check_info.os || '—'}</span>
              <span>{last ? <><Status s={last.hstatus} /><small>{shortName(last.project)} · {fmt(last.started_at)}</small></> : <span className="faint">Jamais déployé</span>}</span>
              <span>{h.check_status ? <Status s={h.check_status} map={CONN_ST} /> : <span className="faint">Non testé</span>}</span>
            </a>
          );
        })}
      </div></section>
    </>
  );
}

export function HostView({ id }: { id: number }) {
  const { S, reload, toast } = useApp();
  const [pw, setPw] = useState('');
  const h = S.hosts.find(x => x.id === id);
  if (!h) return <NotFound />;
  const hist = hostRuns(S, h.id), seen = new Set<string>();
  const perProject = hist.filter(r => !seen.has(r.project) && !!seen.add(r.project));
  const ci = h.check_info;
  return (
    <>
      <Header eyebrow={<a href="#/hotes">Hôtes</a>} title={h.name} sub={<span className="mono-s">{h.address}:{h.port}</span>}>
        <Act className="btn ghost" busyLabel="Test en cours…" onClick={async () => {
          const r = await api<{ status: string; os?: string; msg?: string }>(`/api/hosts/${h.id}/test`, { password: pw });
          toast(r.status === 'ok' ? `Joignable · ${r.os}${pw ? ' · clé d’OpenOps autorisée' : ''}` : `${CONN_ST[r.status][0]} : ${r.msg}`, r.status !== 'ok');
          if (r.status === 'ok') setPw('');
          await reload();
        }}>Tester la connexion</Act>
        <a className="btn ghost" href={`#/hotes/${h.id}/modifier`}>Modifier</a>
      </Header>
      <div className="split">
        <div className="stack">
          <section className="card flush"><CardHead title="Déployé sur cet hôte"><span className="faint">{plural(perProject.length, 'projet')}</span></CardHead>
            {perProject.length ? <div className="rows" style={{ '--cols': 'minmax(0,1fr) 150px 130px' } as React.CSSProperties}>{perProject.map(r => (
              <a key={r.id} className="row" href={`#/executions/${r.id}`}><span><strong>{shortName(r.project)} · {r.playbook}</strong><small>{r.project} @ {r.commit_sha || '—'}{runTags(r)}</small></span><Status s={r.hstatus} /><span className="muted">{fmt(r.started_at)}</span></a>
            ))}</div> : <Pad><Empty text="Aucun playbook déployé sur cet hôte"><a className="btn sm ghost" href="#/projets">Choisir un projet</a></Empty></Pad>}
          </section>
          <section className="card flush"><CardHead title="Historique"><span className="faint">{plural(hist.length, 'exécution')}</span></CardHead>
            {hist.length ? <div className="rows" style={{ '--cols': '150px minmax(0,1fr) 130px' } as React.CSSProperties}>{hist.map(r => (
              <a key={r.id} className="row" href={`#/executions/${r.id}`}><Status s={r.hstatus} /><span><strong>{shortName(r.project)} · {r.playbook}</strong><small>#{r.id}{runTags(r)}</small></span><span className="muted">{fmt(r.started_at)}</span></a>
            ))}</div> : <Pad><Empty text="Rien pour l’instant" /></Pad>}
          </section>
        </div>
        <aside className="stack">
          <section className="card"><CardHead title="Connexion">{h.check_status && <Status s={h.check_status} map={CONN_ST} />}</CardHead>
            {h.check_status ? (
              <dl className="kv">
                {ci.os && <><dt>Système</dt><dd>{ci.os}</dd><dt>Nom</dt><dd>{ci.hostname}</dd><dt>Noyau</dt><dd className="mono-s">{ci.kernel}</dd><dt>Archi</dt><dd>{ci.arch}</dd></>}
                {ci.msg && <><dt>Erreur</dt><dd className="mono-s">{ci.msg}</dd></>}
                <dt>Testé le</dt><dd>{fmt(h.checked_at)}</dd>
              </dl>
            ) : <p className="muted" style={{ margin: 0 }}>Pas encore testé. Le test se connecte en SSH et lit le système de la machine.</p>}
            {h.check_status !== 'ok' && <div style={{ marginTop: 16 }}>
              <Field id="h-pw" label={`Mot de passe SSH de ${h.user || 'l’utilisateur'}`} hint="Premier test : OpenOps se connecte avec ce mot de passe et autorise sa clé SSH sur l’hôte. Jamais enregistré."><input id="h-pw" type="password" value={pw} onChange={e => setPw(e.target.value)} autoComplete="off" aria-describedby="h-pw-hint" /></Field>
            </div>}
          </section>
          <section className="card"><CardHead title="Configuration" />
            <dl className="kv"><dt>Adresse</dt><dd className="mono-s">{h.address}:{h.port}</dd>
              <dt>Clé SSH</dt><dd className="mono-s">{pastedKey(h) ? <span className="faint">clé personnalisée</span> : h.key_file || <span className="faint">clé par défaut d’OpenOps</span>}</dd>
              <dt>Test</dt><dd>{h.user || <span className="faint">utilisateur courant</span>}</dd>
              <dt>Groupes</dt><dd>{h.groups.replaceAll(',', ', ') || '—'}</dd></dl>
            {h.key_pub && <><p className="label" style={{ margin: '20px 0 8px' }}>Clé publique (à avoir dans authorized_keys)</p><pre className="code key">{h.key_pub}</pre></>}
            {h.key_file && !h.key_pub && <p className="hint">Clé introuvable ou illisible par ssh sur le serveur : {h.key_file}</p>}
            {h.vars.trim() && <><p className="label" style={{ margin: '20px 0 8px' }}>Variables d’hôte</p><pre className="code">{h.vars}</pre></>}
            {h.notes.trim() && <><p className="label" style={{ margin: '20px 0 8px' }}>Notes</p><p className="muted" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{h.notes}</p></>}
          </section>
        </aside>
      </div>
    </>
  );
}

export function HostForm({ id }: { id?: number }) {
  const { S, reload, toast } = useApp();
  const [dropKey, setDropKey] = useState(false);
  const h = id ? S.hosts.find(x => x.id === id) : undefined;
  if (id && !h) return <NotFound />;
  return (
    <>
      <Header eyebrow={<a href="#/hotes">Hôtes</a>} title={h ? `Modifier ${h.name}` : 'Nouvel hôte'} />
      <Form style={{ maxWidth: 880 }} onSubmit={async fd => {
        const d = Object.fromEntries(fd) as Record<string, string>;
        const r = await api<{ id: number }>('/api/hosts', { ...d, id: h?.id ?? null, port: Number(d.port) || 22 });
        toast('Hôte enregistré');
        await reload();
        location.hash = `#/hotes/${r.id}`;
      }}>
        <div className="grid2">
          <Field id="h-name" label="Nom" hint="Nom dans l’inventaire : lettres, chiffres, point, tiret"><input id="h-name" name="name" required defaultValue={h?.name} placeholder="vps-paris" autoComplete="off" spellCheck={false} aria-describedby="h-name-hint" /></Field>
          <Field id="h-address" label="Adresse"><input id="h-address" name="address" required defaultValue={h?.address} placeholder="203.0.113.10" autoComplete="off" spellCheck={false} /></Field>
          <Field id="h-port" label="Port SSH"><input id="h-port" name="port" type="number" min={1} max={65535} defaultValue={h?.port ?? 22} /></Field>
          {pastedKey(h)
            ? <Field id="h-key" label="Clé privée SSH" hint="Colle une autre clé plus bas pour la remplacer"><>
                <input type="hidden" name="key_file" value={dropKey ? '' : h!.key_file} />
                <label className="check"><input id="h-key" type="checkbox" checked={dropKey} onChange={e => setDropKey(e.target.checked)} aria-describedby="h-key-hint" /><span><strong>Clé personnalisée enregistrée</strong><small>cocher pour la retirer et revenir à la clé d’OpenOps</small></span></label>
              </></Field>
            : <Field id="h-key" label="Chemin d’une clé sur le serveur" hint="Vide : la clé d’OpenOps (voir Environnement), ou colle une clé plus bas"><input id="h-key" name="key_file" defaultValue={h?.key_file} placeholder="~/.ssh/id_ed25519" autoComplete="off" spellCheck={false} aria-describedby="h-key-hint" /></Field>}
          <Field id="h-user" label="Utilisateur pour le test" hint="Sert au test de connexion. Les playbooks se connectent avec leur propre utilisateur (deploy_user)."><input id="h-user" name="user" defaultValue={h?.user} placeholder="deploy" autoComplete="off" spellCheck={false} aria-describedby="h-user-hint" /></Field>
          <Field id="h-groups" label="Groupes" hint="Séparés par des virgules"><input id="h-groups" name="groups" defaultValue={h?.groups} placeholder="servers" autoComplete="off" spellCheck={false} aria-describedby="h-groups-hint" /></Field>
        </div>
        <Field id="h-keytext" label="Clé privée SSH personnalisée" hint="Facultatif. Colle le bloc « -----BEGIN … PRIVATE KEY----- » complet, sans phrase de passe. Stockée sur le serveur en 0600, jamais réaffichée. Le premier test avec mot de passe dépose sa clé publique sur l’hôte."><textarea id="h-keytext" name="key_text" wrap="off" spellCheck={false} autoComplete="off" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" aria-describedby="h-keytext-hint" /></Field>
        <Field id="h-vars" label="Variables d’hôte" hint="YAML, comme un fichier host_vars. Prioritaires sur les variables locales du projet."><textarea id="h-vars" name="vars" wrap="off" spellCheck={false} defaultValue={h?.vars} placeholder="ansible_become: true" aria-describedby="h-vars-hint" /></Field>
        <Field id="h-notes" label="Notes"><textarea id="h-notes" name="notes" style={{ font: 'inherit' }} defaultValue={h?.notes} /></Field>
        <div className="actions">
          <button className="btn" type="submit">Enregistrer</button><a className="btn ghost" href={h ? `#/hotes/${h.id}` : '#/hotes'}>Annuler</a>
          {h && <Act className="btn danger" style={{ marginLeft: 'auto' }} onClick={async () => {
            if (!confirm('Supprimer cet hôte ? Son historique d’exécutions est conservé.')) return;
            await api(`/api/hosts/${h.id}`, {}, 'DELETE');
            toast('Hôte supprimé');
            await reload();
            location.hash = '#/hotes';
          }}>Supprimer</Act>}
        </div>
      </Form>
    </>
  );
}
