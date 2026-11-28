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
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl enable openops.service >/dev/null 2>&1 || true
  systemctl restart openops.service || true
fi
