// Morceaux communs : contexte de l'app, statuts, boutons avec chargement, Markdown du README.
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { errMsg, type Run, type State } from './api.ts';

export interface App { S: State; reload: () => Promise<void>; toast: (msg: string, err?: boolean) => void }
export const AppCtx = createContext<App>(null!);
export const useApp = () => useContext(AppCtx);

export const RUN_ST: Record<string, [string, string]> = {
  ok: ['Réussi', 'ok'], failed: ['Échec', 'err'], unreachable: ['Injoignable', 'err'], running: ['En cours', 'run'],
  cancelled: ['Annulé', 'off'], interrupted: ['Interrompu', 'warn'], skipped: ['Ignoré', 'off'],
  changed: ['Modifié', 'info'], pending: ['En attente', 'off'],
};
export const CONN_ST: Record<string, [string, string]> = { ok: ['Joignable', 'ok'], unreachable: ['Injoignable', 'err'], failed: ['Erreur', 'err'] };
export const ENV_ST: Record<string, [string, string]> = { set: ['Définie', 'ok'], shell: ['Héritée du shell', 'info'], missing: ['Manquante', 'warn'] };

export function Status({ s, map = RUN_ST }: { s: string; map?: Record<string, [string, string]> }) {
  return <span className={`st ${map[s]?.[1] || 'off'}`}>{map[s]?.[0] || s}</span>;
}

export function Header({ eyebrow, title, sub, children }: { eyebrow?: ReactNode; title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="ph">
      <div className="ph-t">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        {sub && <p className="sub">{sub}</p>}
      </div>
      {children && <div className="ph-a">{children}</div>}
    </header>
  );
}

export const CardHead = ({ title, children }: { title: ReactNode; children?: ReactNode }) => <div className="card-h"><h2>{title}</h2>{children}</div>;
export const Empty = ({ text, children }: { text: ReactNode; children?: ReactNode }) => <div className="empty"><p>{text}</p>{children}</div>;
export const Pad = ({ children }: { children: ReactNode }) => <div className="pad">{children}</div>;
export const NotFound = () => <Header title="Page introuvable" sub="Cette page n’existe pas ou plus"><a className="btn" href="#/">Tableau de bord</a></Header>;
export const Spinner = () => <span className="spin" aria-hidden="true" />;

export function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return <div className="field"><label className="label" htmlFor={id}>{label}</label>{children}{hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}</div>;
}

/** Bouton d'action : spinner et désactivé pendant l'appel, erreur affichée en toast. */
export function Act({ onClick, className = 'btn sm ghost', busyLabel, children, ...rest }: {
  onClick: () => Promise<unknown> | unknown; className?: string; busyLabel?: string; children: ReactNode;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'>) {
  const [busy, setBusy] = useState(false);
  const { toast } = useApp();
  return (
    <button type="button" {...rest} className={className} disabled={busy || rest.disabled} aria-busy={busy}
      onClick={async () => { setBusy(true); try { await onClick(); } catch (e) { toast(errMsg(e), true); } finally { setBusy(false); } }}>
      {busy && busyLabel ? busyLabel : children}
    </button>
  );
}

/** Formulaire non contrôlé : FormData à l'envoi, bouton d'envoi animé (aria-busy) pendant l'appel. */
export function Form({ onSubmit, children, className = 'card', style }: {
  onSubmit: (fd: FormData) => Promise<void>; children: ReactNode; className?: string; style?: React.CSSProperties;
}) {
  const [busy, setBusy] = useState(false);
  const { toast } = useApp();
  return (
    <form className={className} style={style} aria-busy={busy} onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      try { await onSubmit(new FormData(e.currentTarget)); } catch (err) { toast(errMsg(err), true); } finally { setBusy(false); }
    }}>{children}</form>
  );
}

/** Horloge qui avance chaque seconde tant que `on` : durées en direct. */
export function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export const hostRuns = (S: State, hostId: number) =>
  S.runs.flatMap(r => r.targets.filter(t => t.host_id === hostId).map(t => ({ ...r, hstatus: t.status })));
export const projName = (S: State, p: { path: string; source_id: number }) =>
  p.path ? p.path.split('/').pop()! : S.sources.find(s => s.id === p.source_id)?.name || 'racine';
export const runTags = (r: Run) => `${r.options.check ? ' · mode test' : ''}${r.options.tags.length ? ` · ${r.options.tags.join(', ')}` : ''}`;

// ---------- Mini rendu Markdown (README) : tout est échappé avant mise en forme ----------

const esc = (v: string) => v.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export function md(src: string) {
  const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  const cells = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  const lines = src.replace(/\r/g, '').split('\n'), out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    let m: RegExpMatchArray | null;
    if (l.startsWith('```')) {
      const buf: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) buf.push(lines[i]);
      i++;
      out.push(`<pre class="code">${esc(buf.join('\n'))}</pre>`);
    } else if ((m = l.match(/^(#{1,4})\s+(.*)/))) {
      out.push(`<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`);
      i++;
    } else if (/^\s*\|/.test(l)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      const head = rows.length > 1 && rows[1].every(c => /^:?-{2,}:?$/.test(c));
      const body = head ? rows.slice(2) : rows;
      out.push(`<div class="table-wrap"><table>${head ? `<thead><tr>${rows[0].map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^\s*[-*]\s+/.test(l)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*[-*]\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i])) item += ` ${lines[i++].trim()}`;
        items.push(`<li>${inline(item)}</li>`);
      }
      out.push(`<ul>${items.join('')}</ul>`);
    } else if (!l.trim()) {
      i++;
    } else {
      const para: string[] = [];
      do para.push(lines[i++]); while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*\||\s*[-*]\s)/.test(lines[i]));
      out.push(`<p>${inline(para.join(' '))}</p>`);
    }
  }
  return out.join('');
}
