#!/bin/bash
# ADR-060 K2.3 — the ONLY command the restricted user `ops` may run with sudo.
# Installed root-owned (0755) as /usr/local/sbin/pos-ops-read; /etc/sudoers.d/pos-ops allows this
# path and nothing else, so every argument is checked here against a fixed list.
#
# Never add: a pager or editor (shell escape), a free path or unit name, `pm2 describe|env|jlist`
# (they print environment variables = secrets), nginx error.log (request lines with query text).
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root PM2_HOME=/root/.pm2 LC_ALL=C.UTF-8
export PAGER=cat SYSTEMD_PAGER=cat
cd /

LOGS=/root/.pm2/logs
MAX_LINES=5000

usage() {
  cat >&2 <<'TXT'
Kullanım: sudo pos-ops-read <komut>
  release-status            canlı sürüm ve veritabanı migration durumu
  pm2-status                API süreci çalışıyor mu
  api-log out|err <satır>   API günlüğünün son satırları (en çok 5000)
  web-log <satır>           Nginx erişim günlüğünün son satırları (en çok 5000)
  backup-status             son yedeğin sonucu ve saati
TXT
  exit 2
}
lines() { # digits only, 1..MAX_LINES
  [[ "$1" =~ ^[1-9][0-9]{0,3}$ ]] || usage
  (( $1 <= MAX_LINES )) || usage
}
argc() { [[ "$1" -eq "$2" ]] || usage; }

case "${1:-}" in
  release-status) argc $# 1; exec /srv/restoran-pos/bin/pos-release status ;;
  pm2-status)     argc $# 1; exec pm2 status --no-color ;;
  api-log)
    argc $# 3; lines "$3"
    case "$2" in
      out) exec tail -n "$3" -- "$LOGS/pos-api-out.log" ;;
      err) exec tail -n "$3" -- "$LOGS/pos-api-error.log" ;;
      *) usage ;;
    esac ;;
  web-log)        argc $# 2; lines "$2"; exec tail -n "$2" -- /var/log/nginx/access.log ;;
  backup-status)
    argc $# 1
    exec systemctl --no-pager show pg-backup.service -p Result -p ExecMainExitTimestamp ;;
  *) usage ;;
esac
