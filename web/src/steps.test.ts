// npm test : logique des étapes, sans navigateur.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ev } from './api.ts';
import { build, taskState, totals } from './steps.ts';

const ev: Ev[] = [
  { t: 1, e: 'phase', id: 'prepare', state: 'running' },
  { t: 2, e: 'phase', id: 'prepare', state: 'ok' },
  { t: 2, e: 'phase', id: 'playbook', state: 'running' },
  { t: 3, e: 'play', name: 'Prépare' },
  { t: 3, e: 'task', id: 'a', name: 'Paquets' },
  { t: 3, e: 'start', task: 'a', host: 'web' },
  { t: 3, e: 'start', task: 'a', host: 'db' },
  { t: 5, e: 'host', task: 'a', host: 'web', status: 'changed', msg: '' },
  { t: 6, e: 'host', task: 'a', host: 'db', status: 'failed', msg: 'boom', ignored: true },
  { t: 6, e: 'task', id: 'b', name: 'SSH' },
  { t: 6, e: 'start', task: 'b', host: 'web' },
];

test('tâche en cours, tâche finie, échec ignoré', () => {
  const m = build(ev);
  assert.equal(m.phases.prepare.state, 'ok');
  assert.equal(m.phases.playbook.state, 'running');
  assert.equal(m.phases.galaxy.state, 'pending');
  const [a, b] = m.plays[0].tasks;
  assert.equal(a.t1, 6);
  assert.equal(taskState(a, true), 'changed');
  assert.equal(taskState(b, true), 'running');
  assert.equal(m.current?.id, 'b');
  assert.deepEqual(totals(m), { tasks: 2, ok: 1, changed: 1, failed: 0, skipped: 0, unreachable: 0 });
});

test('annulation en pleine tâche puis échec', () => {
  const m = build([...ev, { t: 9, e: 'phase', id: 'playbook', state: 'cancelled' }]);
  assert.equal(m.phases.playbook.state, 'cancelled');
  assert.equal(m.current, undefined);
  assert.equal(taskState(m.plays[0].tasks[1], false), 'cancelled');
  const f = build([...ev, { t: 7, e: 'host', task: 'b', host: 'web', status: 'unreachable', msg: 'ssh' }]);
  assert.equal(taskState(f.plays[0].tasks[1], true), 'unreachable');
});
