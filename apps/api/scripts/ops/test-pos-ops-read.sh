#!/usr/bin/env bash
# Runs a copy of pos-ops-read.sh whose fixed paths point at stubs (ADR-060 PR-2).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/logs"
for c in pm2 systemctl pos-release; do printf '#!/bin/bash\necho "%s $*"\n' "$c" >"$T/bin/$c"; done
chmod +x "$T/bin"/*
printf 'a\nb\nc\n' >"$T/logs/pos-api-out.log"; echo err >"$T/logs/pos-api-error.log"; echo web >"$T/logs/access.log"
echo SECRET >"$T/secret"
sed -e "s#^export PATH=#export PATH=$T/bin:#" -e "s#^LOGS=.*#LOGS=$T/logs#" \
    -e "s#/srv/restoran-pos/bin/#$T/bin/#" -e "s#/var/log/nginx/#$T/logs/#" "$HERE/pos-ops-read.sh" >"$T/run"

n=0
allowed() { local want="$1" got; shift; got=$(bash "$T/run" "$@") || { echo "FAIL rejected: $*"; exit 1; }
  [[ "$got" == "$want" ]] || { echo "FAIL $*: got '$got'"; exit 1; }; n=$((n + 1)); }
denied() { local out rc=0; out=$(bash "$T/run" "$@" 2>/dev/null) || rc=$?
  [[ "$rc" -eq 2 && -z "$out" ]] || { echo "FAIL must be refused: $* (rc=$rc, '$out')"; exit 1; }; n=$((n + 1)); }

allowed "pos-release status" release-status
allowed "pm2 status --no-color" pm2-status
allowed $'b\nc' api-log out 2
allowed err api-log err 10
allowed web web-log 5
allowed "systemctl --no-pager show pg-backup.service -p Result -p ExecMainExitTimestamp" backup-status

denied
denied release-status --help
denied "release-status; id"
denied pm2-status env 0
denied api-log
denied api-log out
denied api-log ../../../etc/restoran-pos/api.env 5
denied api-log out -f
denied api-log out '5 -f'
denied api-log out "+1 $T/secret"
denied api-log out 0
denied api-log out 5001
denied api-log out 99999
denied api-log out 5 "$T/secret"
denied api-log out $'5\n6'
denied web-log "$T/secret"
denied backup-status postgresql
denied deploy main
denied bash
# shellcheck disable=SC2016
denied '$(id)'
echo "PASS ($n checks)"
