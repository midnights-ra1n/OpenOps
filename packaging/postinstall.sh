#!/bin/sh
# Installation et mise à jour (dpkg configure, rpm %post) : utilisateur système, clé SSH, service.
set -e
if ! getent passwd openops >/dev/null; then
  useradd --system --user-group --home-dir /var/lib/openops --shell /usr/sbin/nologin --comment OpenOps openops
fi
install -d -o openops -g openops -m 700 /var/lib/openops /var/lib/openops/.ssh
# Clé avec laquelle Ansible se connecte aux hôtes : affichée dans l'interface (Environnement) pour l'autoriser.
if [ ! -f /var/lib/openops/.ssh/id_ed25519 ]; then
  runuser -u openops -- ssh-keygen -q -t ed25519 -N '' -C "openops@$(uname -n)" -f /var/lib/openops/.ssh/id_ed25519
fi
# Pile PAM de la connexion à l'interface (comptes Linux) ; conservée si tu l'as modifiée.
if [ ! -f /etc/pam.d/openops ]; then
  if [ -f /etc/pam.d/common-auth ]; then
    printf '@include common-auth\n@include common-account\n' >/etc/pam.d/openops
  else
    printf 'auth include password-auth\naccount include password-auth\n' >/etc/pam.d/openops
  fi
fi
# Ouvre le port d'OpenOps dans le pare-feu actif (firewalld sur RHEL, ufw sur Debian/Ubuntu).
port=$(sed -n 's/^PORT=//p' /etc/openops/openops.env 2>/dev/null | tail -1)
port=${port:-8077}
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --quiet --permanent --add-port="$port/tcp" && firewall-cmd --quiet --reload || true
elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow "$port/tcp" comment OpenOps >/dev/null || true
fi
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl enable openops.service openops-auth.socket >/dev/null 2>&1 || true
  systemctl restart openops-auth.socket openops.service || true
fi
