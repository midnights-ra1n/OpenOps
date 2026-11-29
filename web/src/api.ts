// Types de l'API du serveur Rust (server/src) et petits utilitaires d'affichage.

export type RunStatus = 'ok' | 'failed' | 'unreachable' | 'running' | 'cancelled' | 'interrupted' | 'skipped';
export type HostResult = 'ok' | 'changed' | 'failed' | 'skipped' | 'unreachable';

export interface Source {
  id: number; name: string; kind: 'local' | 'git'; location: string; branch: string;
  commit_sha: string | null; dirty: number; synced_at: string | null; error: string | null; has_token: number;
}
export interface Playbook { file: string; title: string }
export interface Project { id: number; source_id: number; path: string; playbooks: Playbook[]; tags: string[]; env: string[]; vars: string }
export interface HostInfo { os?: string; hostname?: string; kernel?: string; arch?: string; msg?: string }
export interface Host {
  id: number; name: string; address: string; port: number; user: string; key_file: string; key_pub: string; groups: string; vars: string; notes: string;
  check_status: 'ok' | 'unreachable' | 'failed' | null; check_info: HostInfo; checked_at: string | null;
}
export interface Target { run_id: number; host_id: number; name: string; status: RunStatus }
export interface RunOptions { tags: string[]; check: boolean; diff: boolean; galaxy: boolean; verbosity: number; passwords: boolean }
export interface Run {
  id: number; project_id: number | null; project: string; source: string; playbook: string; commit_sha: string | null;
  options: RunOptions; status: RunStatus; started_at: string; ended_at: string | null; targets: Target[]; vars?: string;
}
export interface State {
  sources: Source[]; projects: Project[]; hosts: Host[]; runs: Run[]; run_count: number;
  env: string[]; shell_env: string[]; ansible: string | null; ssh_key: string; version: string; user: string;
}
export interface InvHost { name: string; address: string; port: number }
export interface ProjectDetail {
  dir: string; readme: string; defaults: { path: string; text: string }[]; template: string; requirements: boolean; inventory: InvHost[];
}
export interface Activity { id: number; at: string; level: 'info' | 'warn' | 'error'; msg: string }
export interface HostStats { ok: number; changed: number; failures: number; unreachable: number; skipped: number; rescued: number; ignored: number }

/** Une ligne de events.jsonl : étapes OpenOps (phase) ou évènements du plugin Ansible. */
export type Ev =
  | { t: number; e: 'phase'; id: Phase; state: 'running' | 'ok' | 'failed' | 'cancelled' }
  | { t: number; e: 'play'; name: string }
  | { t: number; e: 'task'; id: string; name: string; handler?: boolean }
  | { t: number; e: 'start'; task: string; host: string }
  | { t: number; e: 'host'; task: string; host: string; status: HostResult; msg: string; ignored?: boolean }
  | { t: number; e: 'stats'; hosts: Record<string, HostStats> };
export type Phase = 'prepare' | 'galaxy' | 'playbook';
export interface Live { status: RunStatus; text: string; offset: number; events: Ev[]; events_offset: number }

export async function api<T>(url: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const res = await fetch(url, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) dispatchEvent(new Event('openops:login')); // session absente ou expirée : écran de connexion
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data as T;
}

export const fmt = (s: string | null | undefined) => s ? new Date(s).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
export const plural = (n: number, w: string) => `${n} ${w}${n > 1 ? 's' : ''}`;
export const secs = (s: number) => {
  s = Math.max(0, Math.round(s));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
};
export const dur = (a: string | null, b?: string | null) => a ? secs(((b ? new Date(b) : new Date()).getTime() - new Date(a).getTime()) / 1000) : '—';
export const shortName = (path: string) => path.split('/').pop() || path;
export const family = (p: Project) => p.path.includes('/') ? p.path.slice(0, p.path.lastIndexOf('/')) : '';
export const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e);
