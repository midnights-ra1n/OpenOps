// Transforme les évènements d'une exécution en étapes affichables : phases OpenOps, plays, tâches, résultat par hôte.
import type { Ev, HostResult, HostStats, Phase } from './api.ts';

export type StepState = 'pending' | 'running' | 'ok' | 'changed' | 'failed' | 'unreachable' | 'skipped' | 'cancelled';
export interface HostRun { status: HostResult | 'running'; msg: string; ignored?: boolean; t0?: number; t1?: number }
export interface TaskView { id: string; name: string; handler: boolean; t0: number; t1?: number; hosts: Record<string, HostRun> }
export interface PlayView { name: string; t0: number; tasks: TaskView[] }
export interface PhaseView { state: StepState; t0?: number; t1?: number }
export interface Model { phases: Record<Phase, PhaseView>; plays: PlayView[]; stats?: Record<string, HostStats>; current?: TaskView }

export function build(events: Ev[]): Model {
  const m: Model = { phases: { prepare: { state: 'pending' }, galaxy: { state: 'pending' }, playbook: { state: 'pending' } }, plays: [] };
  const tasks = new Map<string, TaskView>();
  let last: TaskView | undefined;
  for (const e of events) {
    switch (e.e) {
      case 'phase': {
        const p = m.phases[e.id];
        if (!p) break;
        if (e.state === 'running') Object.assign(p, { state: 'running', t0: e.t });
        else Object.assign(p, { state: e.state, t1: e.t });
        if (e.id === 'playbook' && e.state !== 'running' && last && !last.t1) last.t1 = e.t;
        break;
      }
      case 'play':
        if (last && !last.t1) last.t1 = e.t;
        m.plays.push({ name: e.name, t0: e.t, tasks: [] });
        break;
      case 'task': {
        if (!m.plays.length) m.plays.push({ name: '', t0: e.t, tasks: [] });
        if (last && !last.t1) last.t1 = e.t; // tâches jouées l'une après l'autre (stratégie linear)
        last = { id: e.id, name: e.name, handler: !!e.handler, t0: e.t, hosts: {} };
        tasks.set(e.id, last);
        m.plays[m.plays.length - 1].tasks.push(last);
        break;
      }
      case 'start': {
        const t = tasks.get(e.task);
        if (t) t.hosts[e.host] = { status: 'running', msg: '', t0: e.t };
        break;
      }
      case 'host': {
        const t = tasks.get(e.task);
        if (t) t.hosts[e.host] = { status: e.status, msg: e.msg, ignored: e.ignored, t0: t.hosts[e.host]?.t0, t1: e.t };
        break;
      }
      case 'stats':
        m.stats = e.hosts;
    }
  }
  if (m.phases.playbook.state === 'running') m.current = last;
  return m;
}

/** État d'une tâche : le pire résultat de ses hôtes ; « running » tant qu'elle est la tâche en cours. */
export function taskState(t: TaskView, live: boolean): StepState {
  const hs = Object.values(t.hosts);
  if (hs.some(h => h.status === 'unreachable')) return 'unreachable';
  if (hs.some(h => h.status === 'failed' && !h.ignored)) return 'failed';
  if (hs.some(h => h.status === 'running') || (live && !t.t1)) return live ? 'running' : 'cancelled';
  if (hs.some(h => h.status === 'changed')) return 'changed';
  if (hs.length && hs.every(h => h.status === 'skipped')) return 'skipped';
  return 'ok';
}

/** Compteurs par résultat sur toutes les tâches (un hôte compte une fois par tâche). */
export function totals(m: Model) {
  const n = { tasks: 0, ok: 0, changed: 0, failed: 0, skipped: 0, unreachable: 0 };
  for (const p of m.plays) for (const t of p.tasks) {
    n.tasks++;
    for (const h of Object.values(t.hosts)) if (h.status !== 'running') n[h.status === 'failed' && h.ignored ? 'ok' : h.status]++;
  }
  return n;
}
