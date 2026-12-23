#!/usr/bin/env bash
#
# pg-backup.sh — Restoran POS v5 otomatik PostgreSQL yedeği (ADR-023).
#
# OS-level cron/systemd timer ile çalışır (API process'inden BAĞIMSIZ — backup
# yedeklediği sistemden bağımsız olmalı, ADR-023 Soru 1). Akış:
#   pg_dump -Fc  →  age (at-rest şifreli)  →  lokal /var/backups  →  rclone sync
#   (Hetzner Storage Box, off-site)  →  lokal retention temizliği.
#   + pg_dumpall --globals-only --no-role-passwords → age: roller/üyelikler (ADR-051
#   bulgu g — pg_dump DB-içi; rolsüz yeni sunucuya geri yükleme yarım kalır).
#
# Doğrulama (DoD): shellcheck-clean + `--dry-run` exit 0 + `--help`. Gerçek dump
# + Storage Box CI'da test edilemez → sunucu manuel smoke + aylık restore drill
# (docs/ops/backup-strategy.md).
#
# Yapılandırma (ortam değişkenleri, deploy-zamanı — docs/ops/backup-strategy.md):
#   PGDATABASE             Yedeklenecek DB adı           (default: pos_prod)
#   PGUSER                 pg_dump kullanıcısı           (default: postgres)
#   PGHOST                 DB host — BOŞ ise Unix socket + peer auth (User=postgres,
#                          pilot; ADR-023 Amd1). Yalnız uzak DB host için ayarla.  (default: boş)
#   PGPORT                 DB port                       (default: 5432)
#   BACKUP_DIR             Lokal yedek dizini            (default: /var/backups/postgres)
#   AGE_RECIPIENT          age public key (ZORUNLU)      (örn: age1xxxx...)
#   RCLONE_REMOTE          rclone off-site hedefi        (default: storagebox:restoran-pos-backups)
#   RETENTION_DAILY_DAYS   Lokal saklama (gün)           (default: 14)
#   OFFSITE_RETENTION_DAYS Off-site saklama (gün) — copy additive + prune >N gün
#                          (ADR-023 Amd1; GFS 14/8/6 katmanlama v5.1)              (default: 180)
#   HEALTHCHECK_URL        Dead-man's-switch (healthchecks.io) — BOŞ ise no-op.
#                          Başarı→URL, hata→URL/fail, başlangıç→URL/start (ADR-040 OPS-5)  (default: boş)
#   OFFSITE2_REMOTE        İKİNCİ off-site hedef, Hetzner DIŞI (ADR-051 K3 — IONOS, Object
#                          Lock'lu kutu). BOŞ ise adım atlanır. Yalnız `copy --immutable`;
#                          silme YOK (saklamayı sağlayıcının lifecycle kuralı yapar).          (default: boş)
#   HEALTHCHECK2_URL       İkinci kopyanın ayrı dead-man's-switch'i. İkinci kopya hatası
#                          ANA yedeği düşürmez (çıkış 0), yalnız bu URL'e /fail gider.         (default: boş)
#
# Çıkış kodları: 0 başarı | 1 yapılandırma/dump/transfer hatası.

# -E (errtrace): ERR trap fonksiyonların İÇİNDE de çalışsın. Olmadan main() içindeki
# bir hata (ör. Storage Box rclone) betiği bitiriyor ama on_error'ın /fail ping'i
# HİÇ gitmiyordu — alarm yalnız grace dolunca (2-3 sa) geliyordu (2026-11-26 tespit).
set -Eeuo pipefail

readonly SCRIPT_NAME="pg-backup"

PGDATABASE="${PGDATABASE:-pos_prod}"
PGUSER="${PGUSER:-postgres}"
# PGHOST boş → libpq Unix socket + peer auth (User=postgres; ADR-023 Amd1,
# deploy.md:120 pattern). Uzak DB host için ayarla (o zaman scram/şifre gerekir).
PGHOST="${PGHOST:-}"
PGPORT="${PGPORT:-5432}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/postgres}"
AGE_RECIPIENT="${AGE_RECIPIENT:-}"
RCLONE_REMOTE="${RCLONE_REMOTE:-storagebox:restoran-pos-backups}"
RETENTION_DAILY_DAYS="${RETENTION_DAILY_DAYS:-14}"
OFFSITE_RETENTION_DAYS="${OFFSITE_RETENTION_DAYS:-180}"
# ADR-040 (OPS-5) — dead-man's-switch. healthchecks.io check URL'i. BOŞ ise
# ping YAPILMAZ (fail-safe no-op). Başarıda URL'e, başarısızlıkta URL/fail'e,
# başlangıçta URL/start'a GET atılır. healthchecks.io beklenen pencerede ping
# gelmezse (timer bozuk / box down / dump başarısız) ALARM üretir → sessiz
# yedeksizlik kapanır. URL bir secret'tır: env'den gelir, loglanmaz/commit'lenmez.
HEALTHCHECK_URL="${HEALTHCHECK_URL:-}"
OFFSITE2_REMOTE="${OFFSITE2_REMOTE:-}"
HEALTHCHECK2_URL="${HEALTHCHECK2_URL:-}"
export PGDATABASE PGUSER PGPORT
# PGHOST yalnız verilmişse export et (boş → Unix socket/peer; TCP'yi zorlama).
[ -n "${PGHOST}" ] && export PGHOST

DRY_RUN=0

log() {
  echo "[${SCRIPT_NAME}] $*" >&2
}

# ADR-040 (OPS-5) — dead-man's-switch ping. Best-effort: ping başarısızlığı
# yedeği ETKİLEMEZ (|| true). $1: "" başarı | "/start" | "/fail". URL loglanmaz.
ping_hc() {
  [ -z "${HEALTHCHECK_URL}" ] && return 0
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: healthcheck ping ${1:-<success>}"
    return 0
  fi
  curl -fsS -m 10 --retry 2 -o /dev/null "${HEALTHCHECK_URL}${1:-}" \
    || log "uyarı: healthcheck ping başarısız (${1:-success}) — yedek etkilenmedi"
  return 0
}

# ADR-051 K3 — ikinci kopyanın ayrı ping'i (aynı sözleşme; URL loglanmaz).
ping_hc2() {
  [ -z "${HEALTHCHECK2_URL}" ] && return 0
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: healthcheck2 ping ${1:-<success>}"
    return 0
  fi
  curl -fsS -m 10 --retry 2 -o /dev/null "${HEALTHCHECK2_URL}${1:-}" \
    || log "uyarı: healthcheck2 ping başarısız (${1:-success})"
  return 0
}

die() {
  log "HATA: $*"
  ping_hc "/fail"
  exit 1
}

on_error() {
  local exit_code=$?
  log "beklenmeyen hata (satır ${BASH_LINENO[0]}, çıkış ${exit_code})"
  ping_hc "/fail"
  exit "${exit_code}"
}
trap on_error ERR

usage() {
  cat <<'EOF'
pg-backup.sh — Restoran POS v5 PostgreSQL yedeği (ADR-023)

Kullanım:
  pg-backup.sh [--dry-run] [--help]

  --dry-run   Gerçek dump/şifreleme/transfer YAPMAZ; yalnız komut planını yazar.
              (pg_dump/age/rclone kurulu olmasa da çalışır — CI/DoD doğrulaması.)
  --help      Bu yardımı göster.

Yapılandırma ortam değişkenleriyle yapılır (bkz. script başı + docs/ops/backup-strategy.md).
Schedule: systemd timer (öncelikli) veya cron — docs/ops/backup-strategy.md.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --help|-h) usage; exit 0 ;;
    *) die "bilinmeyen argüman: $1 (--help)" ;;
  esac
  shift
done

run() {
  # Komutu çalıştır; --dry-run ise yalnız yazdır.
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: $*"
  else
    "$@"
  fi
}

main() {
  local ts dump_file globals_file dump_tmp globals_tmp
  ts="$(date +%Y%m%d-%H%M%S)"
  dump_file="${BACKUP_DIR}/${PGDATABASE}-${ts}.dump.age"
  globals_file="${BACKUP_DIR}/${PGDATABASE}-${ts}.globals.sql.age"
  # Denetim N-191 — önce geçici ada yazılır, tamamlanınca yerine alınır: elektrik
  # kesilirse yarım dosya sağlam yedek adıyla kalmaz ve dışarı kopyalanmaz.
  dump_tmp="${BACKUP_DIR}/.partial-${ts}.dump"
  globals_tmp="${BACKUP_DIR}/.partial-${ts}.globals"

  log "başladı db=${PGDATABASE} host=${PGHOST:-<socket>}:${PGPORT} hedef=${dump_file}"
  ping_hc "/start"

  # 1) Yapılandırma kontrolü
  if [ -z "${AGE_RECIPIENT}" ]; then
    if [ "${DRY_RUN}" -eq 1 ]; then
      log "DRY-RUN: AGE_RECIPIENT boş (gerçek çalıştırmada ZORUNLU)"
    else
      die "AGE_RECIPIENT (age public key) tanımlı değil — şifresiz yedek yasak (KVKK, ADR-023 Soru 4)"
    fi
  fi

  # 2) Yedek dizini
  run mkdir -p "${BACKUP_DIR}"
  # Önceki çöken koşumdan kalan yarım dosyalar.
  run find "${BACKUP_DIR}" -maxdepth 1 -name '.partial-*' -mmin +360 -delete

  # 2b) Roller (ADR-051 bulgu g): pg_dump yalnız DB içini alır; app_tenant / migrator /
  #     cron_purger + öznitelikleri (LOGIN, BYPASSRLS, CONNECTION LIMIT) + üyelikler
  #     yedekte yoktu. --no-role-passwords BİLİNÇLİ: sunucu kaybında api.env /
  #     pos-secrets.env de kaybolur, parolalar zaten yeniden üretilir (deploy.md §12);
  #     hash taşımak fayda değil yalnız risk. Dump'tan ÖNCE: ucuz adım önce düşer,
  #     rolsüz (yeni sunucuya geri yüklenemeyen) eşsiz dump hiç oluşmaz.
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: pg_dumpall --globals-only --no-role-passwords | age -r \"${AGE_RECIPIENT:-<recipient>}\" > \"${globals_file}\""
  else
    if ! pg_dumpall --globals-only --no-role-passwords | age -r "${AGE_RECIPIENT}" >"${globals_tmp}"; then
      rm -f "${globals_tmp}"
      die "pg_dumpall --globals-only/age başarısız — kısmi dosya silindi"
    fi
    mv "${globals_tmp}" "${globals_file}"
    log "roller yazıldı: ${globals_file}"
  fi

  # 3) pg_dump -Fc → age (at-rest şifreli) → dosya
  #    Custom format kendi sıkıştırır; age tek-recipient public-key şifreler.
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: pg_dump -Fc \"${PGDATABASE}\" | age -r \"${AGE_RECIPIENT:-<recipient>}\" > \"${dump_file}\""
  else
    if ! pg_dump -Fc "${PGDATABASE}" | age -r "${AGE_RECIPIENT}" >"${dump_tmp}"; then
      rm -f "${dump_tmp}"
      die "pg_dump/age başarısız — kısmi dosya silindi"
    fi
    sync "${dump_tmp}" 2>/dev/null || true # best-effort: mv below is what makes the file count
    mv "${dump_tmp}" "${dump_file}"
    log "dump yazıldı: ${dump_file} ($(du -h "${dump_file}" | cut -f1))"
  fi

  # 3b) Lokal retention — off-site adımlarından ÖNCE (denetim N-69): Storage Box
  #     dolar ya da erişilemezse betik orada durur ve yerel disk hiç temizlenmezdi.
  #     Taze ve sağlam dump az önce yazıldığı için en yeni yedek her zaman kalır.
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: find \"${BACKUP_DIR}\" \\( -name '*.dump.age' -o -name '*.globals.sql.age' \\) -mtime +${RETENTION_DAILY_DAYS} -delete"
  else
    find "${BACKUP_DIR}" \( -name '*.dump.age' -o -name '*.globals.sql.age' \) -mtime +"${RETENTION_DAILY_DAYS}" -delete
    log "lokal retention uygulandı (>${RETENTION_DAILY_DAYS} gün silindi)"
  fi

  # 3c) İKİNCİ off-site kopya — Hetzner DIŞI (ADR-051 K3, hesap düzeyi SPOF).
  #     Storage Box adımından ÖNCE: o adım düşerse (hesap askısı = tam da bu kopyanın
  #     var olma sebebi) set -e betiği bitirir; ikinci kopya ondan önce yazılmış olur.
  #     `copy` yalnız eksik dosyaları yükler; `--immutable` var olan bir dosyanın
  #     DEĞİŞTİRİLMESİNİ reddeder (Object Lock'lu kutuda zaten yasak). Silme YOK:
  #     saklamayı IONOS lifecycle kuralı yapar. Hata ANA yedeği düşürmez
  #     (pos-release migration kapısı ikinci sağlayıcının kesintisine bağlanmasın)
  #     — yalnız HEALTHCHECK2 /fail + log.
  if [ -n "${OFFSITE2_REMOTE}" ]; then
    ping_hc2 "/start"
    if [ "${DRY_RUN}" -eq 1 ]; then
      log "DRY-RUN: rclone copy --immutable \"${BACKUP_DIR}\" \"${OFFSITE2_REMOTE}\""
      ping_hc2 ""
    elif rclone copy --immutable --exclude '.partial-*' "${BACKUP_DIR}" "${OFFSITE2_REMOTE}"; then
      log "ikinci off-site copy tamam: ${OFFSITE2_REMOTE}"
      ping_hc2 ""
    else
      log "UYARI: ikinci off-site copy BAŞARISIZ (${OFFSITE2_REMOTE}) — ana yedek etkilenmedi"
      ping_hc2 "/fail"
    fi
  fi

  # 4) Off-site COPY (rclone SFTP → Storage Box; transit SSH/TLS şifreli).
  #    ADR-023 Amd1: `copy` ADDITIVE — off-site kopyayı ASLA silmez. (`sync` mirror
  #    olduğu için off-site'ı local'e = 14 güne düşürür + eskiyi siler = DR veri-kaybı
  #    tuzağı; "haftalık-8/aylık-6" imkansızdı.)
  run rclone copy --exclude '.partial-*' "${BACKUP_DIR}" "${RCLONE_REMOTE}"
  log "off-site copy tamam: ${RCLONE_REMOTE}"

  # 4b) Off-site retention: OFFSITE_RETENTION_DAYS günden eski off-site dump'ları
  #     buda (additive copy sonsuz büyümesin). Düz N gün — GFS 14/8/6 katmanlama v5.1.
  if [ "${DRY_RUN}" -eq 1 ]; then
    log "DRY-RUN: rclone delete \"${RCLONE_REMOTE}\" --min-age ${OFFSITE_RETENTION_DAYS}d"
  else
    rclone delete "${RCLONE_REMOTE}" --min-age "${OFFSITE_RETENTION_DAYS}d"
    log "off-site retention uygulandı (>${OFFSITE_RETENTION_DAYS} gün budandı)"
  fi

  log "tamamlandı"
  ping_hc ""
}

main
