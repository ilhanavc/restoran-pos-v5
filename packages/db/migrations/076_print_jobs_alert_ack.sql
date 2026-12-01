-- 076_print_jobs_alert_ack.sql
-- rollback-compat: additive
--
-- ADR-004 Amendment 15 (Accepted 2026-12-01) — basılamayan mutfak fişi uyarısı.
-- PR-1 (yalnız şema). Bir fırın/ızgara işi 3 denemeden sonra `cancelled`
-- olduğunda kasa ekranında kalıcı şerit çıkar; "Gördüm" ve "Tekrar bas" bu
-- kolonlara yazar. Uyarı ayrı tablo değil, bir sorgudur (K2):
--   status = 'cancelled' AND acknowledged_at IS NULL AND updated_at > now() - 24 sa
--
-- Numara: ADR-055 metni `076`'yı kendi PR-1'i için ayırmıştı; Amd15 K3
-- "birleşme anındaki ilk boş numara" der → bu dosya `076`'yı aldı, ADR-055 PR-1
-- bir sonraki boş numarayı alır (075 emsali: ADR numarası ≠ dosya numarası).
--
-- ADR-049 sınıfı: ADDITIVE — üç nullable kolon (DEFAULT/NOT NULL/CHECK/backfill
-- YOK → tablo yeniden yazımı yok, kilit ~ms) + iki kısmi indeks. Mevcut hiçbir
-- kod yolu bu kolonları okumaz/yazmaz → ayrı geri-alma dosyası YAZILMAZ.
-- Forward-only (ADR-003 §15), idempotent (ADR-003 §16).
--
-- Geri alma: önce KOD (`pos-release rollback`) — eski sürüm kolonları hiç
-- görmez; kolonlar BIRAKILIR (nullable, nötr). `DROP COLUMN` yazma: yeni kod
-- canlıyken düşürmek uyarı uçlarını 42703 ile patlatır.
--
-- ADR'DEN SAPMA (bilinçli, 052/043 emsali): Amd15 K3 FK'leri tek kolonlu yazar
-- (`REFERENCES users(id)`, `REFERENCES print_jobs(id)`). Tek kolonlu FK yalnız
-- id'nin VARLIĞINI doğrular, tenant eşleşmesini DOĞRULAMAZ → başka işletmenin
-- kullanıcısı/işi DB katmanında engellenmezdi. Burada composite FK
-- `(x, tenant_id) → (id, tenant_id)` + kolon-spesifik `ON DELETE SET NULL (x)`
-- kullanılır (kolon listesiz SET NULL, tenant_id NOT NULL'ı da null'layıp 23502
-- ile patlar — 043'ün bug sınıfı). `users (id, tenant_id)` ve
-- `print_jobs (id, tenant_id)` UNIQUE'leri zaten var (ADR-003 §6.5, 000_init).
--
-- "Hepsi dolu ya da hepsi boş" CHECK'i KONMAZ: kullanıcı silinince
-- acknowledged_by_user_id SET NULL olur, acknowledged_at dolu kalır — CHECK bunu
-- 23514 ile kırardı (bilinen tuzak, soft-void actor-FK dersi).
--
-- 🔒 PII YOK: yalnız zaman + iki uuid.

-- 🔒 lock_timeout — 064'ten beri kesintisiz konvansiyon (069/073 deseni). print_jobs
-- baskı sıcak yolunda; risk kuyruklanma: açık bir claim tx'i arkasında ACCESS
-- EXCLUSIVE beklerse tüm baskı onun arkasında durur. 3 sn'de patlar — doğru davranış.
-- `SET LOCAL` tek tx'te sonraki migration'lara sızar → dosya sonunda RESET (068 dersi).
SET LOCAL lock_timeout = '3s';

ALTER TABLE print_jobs
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS acknowledged_by_user_id uuid NULL,
  ADD COLUMN IF NOT EXISTS reprint_job_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'print_jobs_acknowledged_by_user_id_tenant_id_fkey'
  ) THEN
    ALTER TABLE print_jobs
      ADD CONSTRAINT print_jobs_acknowledged_by_user_id_tenant_id_fkey
      FOREIGN KEY (acknowledged_by_user_id, tenant_id) REFERENCES users (id, tenant_id)
      ON DELETE SET NULL (acknowledged_by_user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'print_jobs_reprint_job_id_tenant_id_fkey'
  ) THEN
    ALTER TABLE print_jobs
      ADD CONSTRAINT print_jobs_reprint_job_id_tenant_id_fkey
      FOREIGN KEY (reprint_job_id, tenant_id) REFERENCES print_jobs (id, tenant_id)
      ON DELETE SET NULL (reprint_job_id);
  END IF;
END
$$;

-- Uyarı sorgusu (K2): açık uyarılar tenant + zaman penceresiyle okunur. Kısmi →
-- yalnız onaylanmamış iptaller girer; tablo 30 gün retention ile küçük,
-- CONCURRENTLY gerekmez.
CREATE INDEX IF NOT EXISTS print_jobs_open_alerts_idx
  ON print_jobs (tenant_id, updated_at)
  WHERE status = 'cancelled' AND acknowledged_at IS NULL;

-- Kendine referanslı FK'nin parent-delete kontrolü: 30 günlük purge her silinen
-- iş için `reprint_job_id = <id>` arar; indekssiz her satır tam tarama olurdu.
-- Tekrar basılan iş azınlık → kısmi indeks.
CREATE INDEX IF NOT EXISTS print_jobs_reprint_job_idx
  ON print_jobs (reprint_job_id)
  WHERE reprint_job_id IS NOT NULL;

COMMENT ON COLUMN print_jobs.acknowledged_at IS
  'ADR-004 Amendment 15: basılamayan iş uyarısının kapatıldığı an ("Gördüm" ya da "Tekrar bas"). NULL = uyarı açık (yalnız status=cancelled işler için anlamlı).';
COMMENT ON COLUMN print_jobs.acknowledged_by_user_id IS
  'ADR-004 Amendment 15: uyarıyı kapatan kullanıcı. Kullanıcı silinirse NULL olur, acknowledged_at korunur (all-or-none CHECK bilinçli olarak YOK).';
COMMENT ON COLUMN print_jobs.reprint_job_id IS
  'ADR-004 Amendment 15: bu iş için "Tekrar bas" ile açılan yeni işin id''si; idempotensi anahtarı (dolu ise ikinci tekrar bas yeni iş açmaz).';

RESET lock_timeout;
