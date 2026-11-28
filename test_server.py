"""python3 -m unittest test_server"""
import http.client
import json
import shutil
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

import server

HAS_ANSIBLE = bool(shutil.which('ansible-playbook'))


def write(root, files):
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)


def snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob('*') if p.is_file()}


def wait(rid, timeout=60):
    for _ in range(timeout * 10):
        st = server.one('select status from runs where id = ?', (rid,))['status']
        if st != 'running':
            return st
        time.sleep(0.1)
    return 'running'


class OpenOpsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        server.DATA = self.tmp / 'data'
        server.init()
        self.src = self.tmp / 'playbooks'
        write(self.src, {
            'web/base/playbook.yml': '---\n- name: Prépare le serveur\n  hosts: all\n  gather_facts: false\n  roles:\n'
                                     '    - role: hello\n      tags: [hello, always]\n    - role: hello\n      tags: [ssh]\n',
            'web/base/bootstrap.yml': '- name: Bootstrap\n  hosts: all\n  tasks: []\n',
            'web/base/roles/hello/tasks/main.yml': '- debug:\n    msg: "{{ greeting }} {{ who }} {{ token }}"\n',
            'web/base/group_vars/all/10-defaults.yml': "greeting: bonsoir\nwho: defaut\ntoken: \"{{ lookup('ansible.builtin.env', 'OPENOPS_TEST_TOKEN') }}\"\n",
            'web/base/group_vars/all/90-local.yml': 'who: source\n',
            'web/base/group_vars/all.local.yml.example': 'who: CHANGE_ME\n',
            'web/base/inventory.ini': '[servers]\nnas ansible_host=10.0.0.5 ansible_port=2222 ansible_ssh_private_key_file=~/.ssh/k\n'
                                      '# commentaire\nlocal ansible_connection=local\n[servers:vars]\nx=1\n',
            'web/slow/playbook.yml': '- hosts: all\n  gather_facts: false\n  tasks:\n    - command: sleep 30\n',
            'requirements.yml': '- src: geerlingguy.docker\n',
            'docker-compose.yml': 'services:\n  app:\n    extra_hosts:\n      - "a:1"\n',
        })
        self.sid = server.add_source({'name': 'perso', 'kind': 'local', 'location': str(self.src)})['id']

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def project(self, path):
        return next(p for p in server.state()['projects'] if p['path'] == path)

    def test_scan_and_analyse(self):
        st = server.state()
        self.assertEqual([p['path'] for p in st['projects']], ['web/base', 'web/slow'])
        base = self.project('web/base')
        self.assertEqual([x['file'] for x in base['playbooks']], ['bootstrap.yml', 'playbook.yml'])
        self.assertEqual(base['playbooks'][1]['title'], 'Prépare le serveur')
        self.assertEqual(base['tags'], ['hello', 'ssh'])
        self.assertEqual(base['env'], ['OPENOPS_TEST_TOKEN'])
        self.assertEqual(base['vars'], 'who: source\n')  # 90-local.yml existant repris tel quel
        detail = server.project_detail(base['id'])
        self.assertEqual(detail['template'], 'who: CHANGE_ME\n')
        self.assertEqual([d['path'] for d in detail['defaults']], ['group_vars/all/10-defaults.yml'])  # 90-local jamais exposé

    def test_parse_inventory_and_import(self):
        base = self.project('web/base')
        hosts = server.parse_inventory((self.src / 'web/base/inventory.ini').read_text())
        self.assertEqual(hosts[0], {'name': 'nas', 'address': '10.0.0.5', 'port': 2222, 'user': '',
                                    'key_file': '~/.ssh/k', 'groups': ['servers'], 'vars': {}})
        self.assertEqual(hosts[1]['vars'], {'ansible_connection': 'local'})
        self.assertEqual(server.import_hosts(base['id']), {'created': ['nas', 'local'], 'skipped': []})
        self.assertEqual(server.import_hosts(base['id'])['skipped'], ['nas', 'local'])

    def test_recap(self):
        log = ('web1                       : ok=2    changed=1    unreachable=0    failed=0    skipped=0\n'
               'web2 : ok=0 changed=0 unreachable=1 failed=0\ndb : ok=1 changed=0 unreachable=0 failed=1\n')
        self.assertEqual(server.recap(log), {'web1': 'ok', 'web2': 'unreachable', 'db': 'failed'})

    def test_validation(self):
        bad = [
            lambda: server.save_host({'name': '../evil', 'address': 'x'}),
            lambda: server.save_host({'name': 'a', 'address': 'x', 'groups': 'all'}),
            lambda: server.add_source({'name': 'a', 'kind': 'git', 'location': 'file:///etc'}),
            lambda: server.add_source({'name': 'a', 'kind': 'git', 'location': 'https://moi:secret@github.com/a/b.git'}),
            lambda: server.add_source({'name': 'a', 'kind': 'git', 'location': 'https://github.com/a/b.git', 'branch': '--upload-pack=x'}),
            lambda: server.add_source({'name': 'a', 'kind': 'git', 'location': 'git@github.com:a/b.git', 'token': 'x'}),
            lambda: server.add_source({'name': 'a', 'kind': 'local', 'location': 'relatif/chemin'}),
            lambda: server.save_env({'name': 'A B', 'value': 'x'}),
        ]
        for call in bad:
            with self.assertRaises(server.Bad):
                call()

    def test_delete_local_source_keeps_folder(self):
        before = snapshot(self.src)
        server.delete_source(self.sid)
        self.assertEqual(snapshot(self.src), before)
        self.assertEqual(server.state()['projects'], [])

    def test_http_guards(self):
        httpd = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            def call(method, path, headers):
                c = http.client.HTTPConnection('127.0.0.1', httpd.server_port)
                c.request(method, path, body='{}', headers=headers)
                res = c.getresponse()
                return res.status, json.loads(res.read() or b'{}')
            self.assertEqual(call('POST', '/api/hosts', {'Host': 'evil.example'})[0], 403)
            self.assertEqual(call('POST', '/api/hosts', {'Content-Type': 'text/plain'})[0], 415)
            self.assertEqual(call('POST', '/api/hosts', {'Content-Type': 'application/json'})[0], 400)
            server.save_env({'name': 'SECRET_X', 'value': 'ne-doit-pas-sortir'})
            status, body = call('GET', '/api/state', {})
            self.assertEqual(status, 200)
            self.assertNotIn('ne-doit-pas-sortir', json.dumps(body))
        finally:
            httpd.shutdown()
            httpd.server_close()

    @unittest.skipUnless(HAS_ANSIBLE, 'ansible-playbook absent')
    def test_run_uses_local_vars_env_and_never_touches_source(self):
        before = snapshot(self.src)
        base = self.project('web/base')
        hid = server.save_host({'name': 'local', 'address': '127.0.0.1', 'vars': 'ansible_connection: local\n'})['id']
        server.save_env({'name': 'OPENOPS_TEST_TOKEN', 'value': 'jeton42'})
        run = server.start_run({'project_id': base['id'], 'playbook': 'playbook.yml', 'host_ids': [hid],
                                'vars': 'who: openops\n', 'tags': ['hello'], 'ssh_password': 'pw'})
        st = wait(run['id'])
        log = server.run_log(run['id'], 0)['text']
        self.assertEqual(st, 'ok', log)
        self.assertIn('bonsoir openops jeton42', log)  # 90-local de la source ignoré, env injecté
        self.assertNotIn('pw', log.replace('passwords', ''))
        self.assertEqual(server.run_detail(run['id'])['targets'][0]['status'], 'ok')
        self.assertEqual(self.project('web/base')['vars'], 'who: openops\n')
        run_dir = server.DATA / 'runs' / str(run['id'])
        self.assertFalse((run_dir / 'secrets.json').exists())
        self.assertFalse((run_dir / 'src').exists())
        self.assertEqual(snapshot(self.src), before)

    @unittest.skipUnless(HAS_ANSIBLE, 'ansible-playbook absent')
    def test_cancel(self):
        slow = self.project('web/slow')
        hid = server.save_host({'name': 'local', 'address': '127.0.0.1', 'vars': 'ansible_connection: local\n'})['id']
        run = server.start_run({'project_id': slow['id'], 'playbook': 'playbook.yml', 'host_ids': [hid]})
        for _ in range(100):  # attend qu'ansible tourne vraiment
            if run['id'] in server.PROCS:
                break
            time.sleep(0.1)
        time.sleep(1.5)
        server.cancel_run(run['id'])
        self.assertEqual(wait(run['id'], timeout=15), 'cancelled')
        self.assertEqual(server.run_detail(run['id'])['targets'][0]['status'], 'cancelled')


if __name__ == '__main__':
    unittest.main()
