#!/bin/sh
# Test d'installation (CI, dans chaque distribution) : le paquet installé lance un vrai playbook, étapes comprises.
set -eu
openops --version
ansible-playbook --version | head -1
test -f /var/lib/openops/.ssh/id_ed25519.pub

# Connexion par compte Linux : script PAM lancé en root (comme par openops-auth.socket), admins seulement
py=$(command -v python3 || echo /usr/libexec/platform-python)
admin=$(getent group sudo >/dev/null && echo sudo || echo wheel)
useradd -m -G "$admin" smoke && echo 'smoke:Sm0ke-pass' | chpasswd
useradd -m simple && echo 'simple:Sm0ke-pass' | chpasswd
pam() { printf '%s\0%s' "$1" "$2" | "$py" -I /usr/lib/openops/openops_pam.py; }
[ "$(pam smoke Sm0ke-pass)" = ok ] || { echo "PAM : bon mot de passe refusé" >&2; cat /etc/pam.d/openops >&2; exit 1; }
[ "$(pam smoke mauvais)" = refused ] || { echo "PAM : mauvais mot de passe accepté" >&2; exit 1; }
[ "$(pam simple Sm0ke-pass)" = refused ] || { echo "PAM : compte non admin accepté" >&2; exit 1; }
# Sans systemd (conteneur), le serveur lance le script sous openops : il ne vérifie que son propre compte
usermod -aG "$admin" openops && echo 'openops:Sm0ke-pass' | chpasswd

mkdir -p /tmp/pb/smoke
cat > /tmp/pb/smoke/playbook.yml <<'EOF'
- name: Smoke
  hosts: all
  gather_facts: true
  tasks:
    - name: Bonjour
      ansible.builtin.debug: {msg: bonjour}
EOF
chmod -R a+rX /tmp/pb

runuser -u openops -- env HOME=/var/lib/openops OPENOPS_DATA=/var/lib/openops/data /usr/bin/openops >/tmp/openops.log 2>&1 &
api() { curl -sSf -b /tmp/jar -c /tmp/jar -H 'Content-Type: application/json' "http://127.0.0.1:8077/api/$1" ${2:+-d "$2"}; }
for _ in $(seq 30); do curl -sf http://127.0.0.1:8077/ >/dev/null && break; sleep 1; done
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8077/api/state)" = 401 ] || { echo "API accessible sans connexion" >&2; exit 1; }
api login '{"user":"openops","password":"Sm0ke-pass"}' || { echo "Connexion à l'interface en échec" >&2; cat /tmp/openops.log >&2; exit 1; }

api sources '{"name":"smoke","kind":"local","location":"/tmp/pb"}'
api hosts '{"name":"local","address":"127.0.0.1","vars":"ansible_connection: local\n"}'
api hosts/1/test '{}' >/tmp/test.json
grep -q '"status":"ok"' /tmp/test.json || { echo "Test de connexion en échec" >&2; cat /tmp/test.json /tmp/openops.log >&2; exit 1; }
project=$(api state | sed -n 's/.*"projects":\[{"id":\([0-9]*\).*/\1/p')
api runs "{\"project_id\":$project,\"playbook\":\"playbook.yml\",\"host_ids\":[1]}"
for _ in $(seq 120); do api runs/1 | grep -q '^{"id":1,.*"status":"running"' || break; sleep 1; done

api runs/1/live >/tmp/live.json
if ! grep -q '^{"status":"ok"' /tmp/live.json || ! grep -q '"e":"stats"' /tmp/live.json; then
  echo "Échec du déploiement de test" >&2
  cat /tmp/live.json /tmp/openops.log >&2
  exit 1
fi
echo "OpenOps installé et fonctionnel"
