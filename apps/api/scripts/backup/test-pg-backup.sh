#!/usr/bin/env bash
# Runs the real pg-backup.sh with stub binaries (audit N-69): a broken off-site target must not stop
# the local clean-up, must still alarm, and must never cost the fresh dump.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/stubs" "$T/backups"
check() { local d="$1"; shift; if "$@"; then echo "  ok  $d"; else echo "  FAIL $d"; cat "$T/out"; exit 1; fi; }

for name in pg_dump pg_dumpall; do printf '#!/usr/bin/env bash\necho dump\n' >"$T/stubs/$name"; done
printf '#!/usr/bin/env bash\ncat\n' >"$T/stubs/age"
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho "$*" >>"$STUB_CURL"\n' >"$T/stubs/curl"
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho "$*" >>"$STUB_RCLONE"\n[[ -z "${STUB_RCLONE_FAIL:-}" ]]\n' >"$T/stubs/rclone"
chmod +x "$T/stubs"/*
export PATH="$T/stubs:$PATH" STUB_CURL="$T/curl" STUB_RCLONE="$T/rclone"
export BACKUP_DIR="$T/backups" AGE_RECIPIENT=age1test RETENTION_DAILY_DAYS=3 HEALTHCHECK_URL=https://hc.test/x

old="$T/backups/pos_prod-20200101-000000.dump.age"
fresh() { find "$T/backups" -name '*.dump.age' -mtime -1 -size +0 | wc -l; }

echo old >"$old"; touch -d '10 days ago' "$old"
if STUB_RCLONE_FAIL=1 bash "$HERE/pg-backup.sh" >"$T/out" 2>&1; then echo "  FAIL off-site failure must be reported"; exit 1; fi
check "off-site down: old local file removed" [ ! -e "$old" ]
check "off-site down: fresh dump kept" [ "$(fresh)" -ge 1 ]
check "off-site down: alarm sent" grep -q '/fail' "$T/curl"

rm -f "$T/curl"
bash "$HERE/pg-backup.sh" >"$T/out" 2>&1 || { cat "$T/out"; exit 1; }
check "healthy run: no alarm" bash -c "! grep -q /fail '$T/curl'"
check "healthy run: no partial file left" bash -c "! ls -A '$T/backups' | grep -q partial"
check "partial files are never copied off-site" grep -q -- "copy --exclude .partial-" "$T/rclone"

# N-191: a dump that breaks half-way must not leave a file that looks like a good backup.
n="$(fresh)"
printf '#!/usr/bin/env bash\necho half; exit 1\n' >"$T/stubs/pg_dump"
sleep 1
if bash "$HERE/pg-backup.sh" >"$T/out" 2>&1; then echo "  FAIL a broken dump must fail"; exit 1; fi
check "broken dump: no new backup file" [ "$(fresh)" = "$n" ]
check "broken dump: no partial file left" bash -c "! ls -A '$T/backups' | grep -q 'partial.*dump'"
echo PASS
