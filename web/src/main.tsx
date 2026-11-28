import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, errMsg, type State } from './api.ts';
import './app.css';
import { ActivityView, EnvView, SourcesView } from './pages/settings.tsx';
import { HostForm, HostView, HostsView } from './pages/hosts.tsx';
import { Dashboard } from './pages/dashboard.tsx';
import { Deploy, ProjectsView } from './pages/projects.tsx';
import { RunView, RunsView } from './pages/runs.tsx';
import { AppCtx, Field, Header, NotFound, Spinner } from './ui.tsx';

const NAV: [string, string][] = [['', 'Tableau de bord'], ['projets', 'Projets'], ['hotes', 'Hôtes'], ['executions', 'Exécutions']];
const NAV2: [string, string][] = [['environnement', 'Environnement'], ['sources', 'Sources'], ['activite', 'Activité']];

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => { setHash(location.hash); scrollTo(0, 0); document.getElementById('main')?.focus({ preventScroll: true }); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash.replace(/^#\/?/, '').split('/');
}

function Login({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form className="card login" aria-busy={busy} onSubmit={async e => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      setBusy(true);
      setError('');
      try { await api('/api/login', { user: fd.get('user'), password: fd.get('password') }); onDone(); }
      catch (err) { setError(errMsg(err)); }
      finally { setBusy(false); }
    }}>
      <h1>Connexion</h1>
      <p className="sub">Compte Linux de ce serveur (root, sudo, wheel ou admin)</p>
      <Field id="l-user" label="Utilisateur"><input id="l-user" name="user" required autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus /></Field>
      <Field id="l-pass" label="Mot de passe"><input id="l-pass" name="password" type="password" required autoComplete="current-password" /></Field>
      {error && <p className="login-err" role="alert">{error}</p>}
      <button className="btn" type="submit" disabled={busy}>{busy ? 'Vérification…' : 'Se connecter'}</button>
    </form>
  );
}

function App() {
  const [S, setS] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [login, setLogin] = useState(false);
  const [toastState, setToast] = useState({ msg: '', err: false, show: false });
  const toastTimer = useRef(0);
  const reload = useCallback(async () => setS(await api<State>('/api/state')), []);
  const toast = useCallback((msg: string, err = false) => {
    setToast({ msg, err, show: true });
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(t => ({ ...t, show: false })), err ? 7000 : 4000);
  }, []);
  useEffect(() => {
    const on = () => { setLogin(true); setS(null); };
    addEventListener('openops:login', on);
    return () => removeEventListener('openops:login', on);
  }, []);
  useEffect(() => { reload().catch(e => setError(errMsg(e))); }, [reload]);
  const logout = async () => { await api('/api/logout', {}).catch(() => {}); setS(null); setLogin(true); };
  // Tant qu'un déploiement tourne, l'état est relu : compteurs, statuts d'hôtes et listes restent à jour.
  const running = S?.runs.filter(r => r.status === 'running').length ?? 0;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => reload().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [running, reload]);

  const [page = '', a, b] = useHash();
  let view;
  if (login) view = <Login onDone={() => { setLogin(false); setError(''); reload().catch(e => setError(errMsg(e))); }} />;
  else if (!S) view = error ? <Header title="Serveur injoignable" sub={error} /> : <p className="loading"><Spinner /> Chargement…</p>;
  else if (page === '') view = <Dashboard />;
  else if (page === 'projets') view = a ? <Deploy key={`${a}/${b}`} id={Number(a)} rid={b ? Number(b) : undefined} /> : <ProjectsView />;
  else if (page === 'hotes') view = a === 'nouveau' ? <HostForm /> : b === 'modifier' ? <HostForm id={Number(a)} key={a} /> : a ? <HostView id={Number(a)} /> : <HostsView />;
  else if (page === 'executions') view = a ? <RunView key={a} id={Number(a)} /> : <RunsView />;
  else if (page === 'environnement') view = <EnvView />;
  else if (page === 'sources') view = <SourcesView />;
  else if (page === 'activite') view = <ActivityView />;
  else view = <NotFound />;

  const link = ([p, label]: [string, string]) => (
    <a key={p} href={`#/${p}`} aria-current={p === page ? 'page' : undefined}>
      {label}{p === 'executions' && running > 0 && <span className="count" aria-label="en cours">{running}</span>}
    </a>
  );
  return (
    <>
      <a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Aller au contenu</a>
      <header className="top">
        <div className="top-in">
          <a className="brand" href="#/"><img src="/logo.svg" alt="" width="24" height="24" />OpenOps</a>
          <nav className="nav" aria-label="Navigation principale">
            {S && <>{NAV.map(link)}<span className="sep" aria-hidden="true" />{NAV2.map(link)}
              <button type="button" className="out" onClick={logout} title={`Connecté : ${S.user}`}>Déconnexion</button></>}
          </nav>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        {S ? <AppCtx.Provider value={{ S, reload, toast }}>{view}</AppCtx.Provider> : view}
      </main>
      <div className={`toast${toastState.show ? ' show' : ''}${toastState.err ? ' err' : ''}`} role="status" aria-live="polite">{toastState.msg}</div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
