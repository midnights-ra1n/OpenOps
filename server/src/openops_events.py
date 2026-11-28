"""OpenOps : écrit chaque étape d'ansible-playbook (play, tâche, résultat par hôte) dans $OPENOPS_EVENTS, une ligne JSON par évènement.

Déposé par OpenOps dans callback_plugins/ à côté du playbook (copie de travail) : chargé d'office, sans toucher à ansible.cfg.
"""
import json
import os
import time

from ansible.plugins.callback import CallbackBase

DOCUMENTATION = '''
name: openops_events
type: notification
short_description: Étapes du playbook en JSON pour OpenOps
description: Écrit play, tâches et résultats par hôte dans le fichier désigné par OPENOPS_EVENTS.
'''


def parts(r):
    """(hôte, tâche, résultat) : attributs publics depuis ansible-core 2.19, privés avant."""
    try:
        return r.host, r.task, r.result
    except AttributeError:
        return r._host, r._task, r._result


def message(res):
    for k in ('msg', 'stderr', 'reason'):
        v = res.get(k)
        if v:
            return str(v)[-2000:]
    return ''


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = 'notification'
    CALLBACK_NAME = 'openops_events'
    CALLBACK_NEEDS_ENABLED = False   # chargé dès qu'il est dans un dossier callback_plugins
    CALLBACK_NEEDS_WHITELIST = False

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        path = os.environ.get('OPENOPS_EVENTS')
        self.out = open(path, 'a', buffering=1, encoding='utf-8') if path else None

    def emit(self, e, **kw):
        if self.out:
            self.out.write(json.dumps({'t': round(time.time(), 3), 'e': e, **kw}, ensure_ascii=False, default=str) + '\n')

    def v2_playbook_on_play_start(self, play):
        self.emit('play', name=play.get_name().strip())

    def v2_playbook_on_task_start(self, task, is_conditional):
        self.emit('task', id=str(task._uuid), name=task.get_name().strip())

    def v2_playbook_on_handler_task_start(self, task):
        self.emit('task', id=str(task._uuid), name=task.get_name().strip(), handler=True)

    def v2_runner_on_start(self, host, task):
        self.emit('start', task=str(task._uuid), host=host.get_name())

    def result(self, r, status, **kw):
        host, task, res = parts(r)
        self.emit('host', task=str(task._uuid), host=host.get_name(), status=status, msg=message(res) if status in ('failed', 'unreachable') else '', **kw)

    def v2_runner_on_ok(self, r):
        res = parts(r)[2]
        f = res.get('ansible_facts') or {}
        # Système de l'hôte, quand la tâche a collecté les facts (test de connexion, gather_facts)
        facts = {'facts': {'os': f"{f.get('ansible_distribution', '')} {f.get('ansible_distribution_version', '')}".strip(),
                           'hostname': f.get('ansible_hostname', ''), 'kernel': f.get('ansible_kernel', ''),
                           'arch': f.get('ansible_architecture', '')}} if 'ansible_distribution' in f else {}
        self.result(r, 'changed' if res.get('changed') else 'ok', **facts)

    def v2_runner_on_failed(self, r, ignore_errors=False):
        self.result(r, 'failed', ignored=bool(ignore_errors))

    def v2_runner_on_skipped(self, r):
        self.result(r, 'skipped')

    def v2_runner_on_unreachable(self, r):
        self.result(r, 'unreachable')

    def v2_playbook_on_stats(self, stats):
        self.emit('stats', hosts={h: stats.summarize(h) for h in sorted(stats.processed)})
