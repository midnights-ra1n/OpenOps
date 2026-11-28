#!/bin/sh
# Désinstallation seulement (dpkg remove, rpm %preun à 0) : arrête le service, referme le port. /var/lib/openops est conservé.
case "$1" in
  remove | 0)
    if [ -d /run/systemd/system ]; then systemctl disable --now openops.service openops-auth.socket >/dev/null 2>&1 || true; fi
    rm -f /etc/pam.d/openops
    port=$(sed -n 's/^PORT=//p' /etc/openops/openops.env 2>/dev/null | tail -1)
    port=${port:-8077}
    if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
      firewall-cmd --quiet --permanent --remove-port="$port/tcp" && firewall-cmd --quiet --reload || true
    elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
      ufw delete allow "$port/tcp" >/dev/null 2>&1 || true
    fi
    ;;
esac
exit 0
