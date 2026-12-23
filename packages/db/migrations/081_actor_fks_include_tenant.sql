-- 081_actor_fks_include_tenant.sql
-- rollback-compat: additive
--
-- Bağımsız denetim N-24 — tek kolonlu FK yalnız id'nin VARLIĞINI doğrular,
-- kaydın aynı işletmeye ait olduğunu doğrulamaz. Yedi ilişki 076'daki desene
-- geçer: `(x, tenant_id) → (id, tenant_id)` + kolon-spesifik SET NULL (kolon
-- listesiz SET NULL, NOT NULL olan tenant_id'yi de boşaltıp 23502 verir).
--
-- Canlı ölçüm (2026-12-23, salt okunur): payments.created/voided ve
-- refresh_tokens.parent'ta işletmesi uyuşmayan satır 0. Uyuşmayan satır olsaydı
-- ADD CONSTRAINT 23503 ile durur, hiçbir şey değişmezdi (tek transaction).
--
-- `audit_logs.actor_user_id` BİLİNÇLİ dışarıda: denetim izi, platform işlemini
-- başka işletmenin satırına yazabilir (S6) ve en büyük tablo odur.
--
-- ADDITIVE: eski kod aynı satırları yazmaya devam eder (aktör her zaman JWT'deki
-- aynı işletmenin kullanıcısıdır) → geri alma dosyası yazılmaz (ADR-049).
-- Kilit: en büyük tablo ~7 bin satır, doğrulama milisaniyeler. Forward-only.

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refresh_tokens_id_tenant_id_key') THEN
    ALTER TABLE refresh_tokens
      ADD CONSTRAINT refresh_tokens_id_tenant_id_key UNIQUE (id, tenant_id);
  END IF;
END
$$;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('payments',                'created_by_user_id',        'users'),
      ('payments',                'voided_by_user_id',         'users'),
      ('refresh_tokens',          'parent_id',                 'refresh_tokens'),
      ('order_item_batches',      'created_by_user_id',        'users'),
      ('agent_registration_keys', 'created_by_user_id',        'users'),
      ('caller_bridge_keys',      'created_by_user_id',        'users'),
      ('tenant_settings',         'caller_id_station_user_id', 'users')
    ) AS t(tbl, col, target)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = format('%s_%s_tenant_id_fkey', r.tbl, r.col)
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I, tenant_id) REFERENCES %I (id, tenant_id) ON DELETE SET NULL (%I)',
        r.tbl, format('%s_%s_tenant_id_fkey', r.tbl, r.col), r.col, r.target, r.col
      );
    END IF;
    -- Eski tek kolonlu FK: aynı ilişki artık yukarıdakiyle korunuyor.
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', r.tbl, format('%s_%s_fkey', r.tbl, r.col));
  END LOOP;
END
$$;

RESET lock_timeout;
