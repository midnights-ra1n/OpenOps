#!/bin/sh
# Désinstallation seulement (dpkg remove, rpm %preun à 0) : arrête le service. /var/lib/openops est conservé.
case "$1" in
  remove | 0) if [ -d /run/systemd/system ]; then systemctl disable --now openops.service >/dev/null 2>&1 || true; fi ;;
esac
exit 0
