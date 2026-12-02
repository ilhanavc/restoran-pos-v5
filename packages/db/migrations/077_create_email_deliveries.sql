-- 077_create_email_deliveries.sql
-- rollback-compat: additive
--
-- ADR-056 K3.2-K3.3 (Accepted 2026-12-02) — işlemsel e-postanın PII'siz kalıcı
-- TESLİM DEFTERİ. PR-1 (arayüz + defter + kuyruk). Numara: ADR metni `077` der,
-- uygulama notu "birleşme anındaki ilk boş numara" der; bugün main `076`'da
-- bitiyor → `077`. ADR-055 PR-1 önce birleşirse bu dosya yeniden numaralanır.
--
-- ADR-049 sınıfı: ADDITIVE (yeni tablo; mevcut hiçbir kod yolu okumaz/yazmaz)
-- → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3). Forward-only (ADR-003 §15),
-- idempotent (ADR-003 §16). Geri alma: önce KOD (`pos-release rollback`) — eski
-- sürüm bu tabloyu hiç kullanmaz; tablo BIRAKILIR.
--
-- NEDEN DEFTER, OUTBOX DEĞİL (ADR-056 K3 B): kuyruk bellekte; DB'ye yalnız
-- muhasebe yazılır. 🔒 TABLODA DÜZ ADRES, KONU, GÖVDE, DEĞİŞKEN, BELİRTEÇ YOK.
-- Alıcı yalnız `recipient_hmac` = HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:' ||
-- kanonik adres) — alıcı başına sınırı (K6.5) saymak için. Metin kolonlarının
-- CHECK'leri kasten dar: `@` içeren hiçbir değer `template`/`idempotency_key`/
-- `error_code`'a giremez (yanlışlıkla adres yazan bir kod INSERT'te patlar).
--
-- 🔑 YETKİ (ADR-056 K3.3 + ADR-054 K2.2 "RLS'siz yeni tablo" kuralı):
--   · `app_tenant`  → SELECT, INSERT, UPDATE (silme YOK). Gönderici uygulama
--     havuzuyla yazar; kayıt uçları da (ADR-055) aynı havuzu kullanır.
--   · `cron_purger` → SELECT, DELETE (90 gün saklama, `ttl-cleanup`).
--   · `app_admin`   → yalnız SELECT (NOLOGIN ops okuma rolü; diğer platform
--     tablolarıyla aynı kalıp — ADR metni bu rolü anmıyor).
--   · `app_signup`  → HİÇ. Rol bugün yok (ADR-055 PR-1 açar); varsa REVOKE.
-- Bilinen ödünleşim (K3.3): `app_tenant` başka işletmenin defter satırını
-- güncelleyebilir — etkisi yalnız e-posta muhasebesi, kişisel/işletme verisi yok.
--
-- 🔒 KİLİT PROFİLİ: yalnız yeni tablo + `tenants`'a FK (FK tanımı `tenants`'ta
-- SHARE ROW EXCLUSIVE alır, kısa). Sipariş/baskı yolları etkilenmez.
-- `lock_timeout` 064'ten beri konvansiyon; `SET LOCAL` tek tx'te sonraki
-- migration'lara sızar → dosya sonunda `RESET` (068 dersi).

SET LOCAL lock_timeout = '3s';

-- `status` TEXT + CHECK, Postgres ENUM DEĞİL (enum migration tuzağı).
-- `error_code` kapalı kümesi TS tarafında (`EmailErrorCodeSchema`); DB yalnız
-- biçimi (küçük harf + alt çizgi) zorlar → PR-2 yeni kod eklerken migration
-- gerekmez, ama serbest metin / sağlayıcı yanıtı giremez.
CREATE TABLE IF NOT EXISTS public.email_deliveries (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key     TEXT        NOT NULL
    CONSTRAINT email_deliveries_idempotency_key_key UNIQUE
    CONSTRAINT email_deliveries_idempotency_key_format
    CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,200}$'),
  template            TEXT        NOT NULL
    CONSTRAINT email_deliveries_template_format
    CHECK (template ~ '^[a-z]+\.[A-Za-z]{1,60}$'),
  recipient_hmac      TEXT        NOT NULL
    CONSTRAINT email_deliveries_recipient_hmac_format
    CHECK (recipient_hmac ~ '^[0-9a-f]{64}$'),
  tenant_id           UUID        NULL REFERENCES public.tenants(id) ON DELETE SET NULL,
  status              TEXT        NOT NULL DEFAULT 'queued'
    CONSTRAINT email_deliveries_status_check
    CHECK (status IN ('queued', 'sent', 'failed', 'dropped')),
  attempts            INTEGER     NOT NULL DEFAULT 0
    CONSTRAINT email_deliveries_attempts_check CHECK (attempts >= 0),
  provider_message_id TEXT        NULL
    CONSTRAINT email_deliveries_provider_message_id_length
    CHECK (char_length(provider_message_id) <= 200),
  error_code          TEXT        NULL
    CONSTRAINT email_deliveries_error_code_format
    CHECK (error_code ~ '^[a-z_]{1,40}$'),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Sınırların (K6.5) saydığı an: ilk kuyruğa alınışta = created_at, gönderilmemiş
  -- bir anahtar yeniden kuyruğa alınınca now() (security review HIGH/MEDIUM-2: aksi
  -- hâlde 24 saatten eski bir anahtarın yeniden gönderimi sayılmazdı).
  last_queued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at             TIMESTAMPTZ NULL,
  CONSTRAINT email_deliveries_sent_has_sent_at
    CHECK (status <> 'sent' OR sent_at IS NOT NULL)
);

-- Alıcı başına 24 sa sayımı (K6.5).
CREATE INDEX IF NOT EXISTS email_deliveries_recipient_queued_idx
  ON public.email_deliveries (recipient_hmac, last_queued_at);
-- Küresel günlük tavan (K6.5).
CREATE INDEX IF NOT EXISTS email_deliveries_queued_idx
  ON public.email_deliveries (last_queued_at);
-- 90 gün saklama silmesi.
CREATE INDEX IF NOT EXISTS email_deliveries_created_idx
  ON public.email_deliveries (created_at);
-- "Uyarı e-postası gitti mi?" ops sorgusu (K8.4) + FK SET NULL.
CREATE INDEX IF NOT EXISTS email_deliveries_tenant_idx
  ON public.email_deliveries (tenant_id) WHERE tenant_id IS NOT NULL;

-- RLS bilinçli olarak YOK (ADR-056 K3.2) — güvence yetki düzeyinde.
REVOKE ALL ON public.email_deliveries FROM app_tenant;
GRANT SELECT, INSERT, UPDATE ON public.email_deliveries TO app_tenant;
REVOKE ALL ON public.email_deliveries FROM cron_purger;
GRANT SELECT, DELETE ON public.email_deliveries TO cron_purger;
REVOKE ALL ON public.email_deliveries FROM app_admin;
GRANT SELECT ON public.email_deliveries TO app_admin;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_signup') THEN
    REVOKE ALL ON public.email_deliveries FROM app_signup;
  END IF;
END
$$;

COMMENT ON TABLE public.email_deliveries IS
  'ADR-056 K3.2: işlemsel e-posta teslim defteri (kuyruk bellekte). Düz adres, konu, gövde, değişken, belirteç YOK; alıcı yalnız HMAC. RLS YOK (platform tablosu): app_tenant SELECT/INSERT/UPDATE, cron_purger SELECT/DELETE (90 gün), app_admin SELECT, app_signup hiç.';

COMMENT ON COLUMN public.email_deliveries.idempotency_key IS
  'Şablon + iş kimliği (ör. signup.verify:<signup_request_id>:<n>); PII taşımaz (K4.3). Tekil: INSERT … ON CONFLICT; status = sent ise yeniden gönderilmez.';

COMMENT ON COLUMN public.email_deliveries.last_queued_at IS
  'Alıcı başına ve küresel sınırın (K6.5) saydığı an: ilk kuyruğa alınış, gönderilmemiş anahtar yeniden kuyruğa alınınca now(). Saklama (90 gün) created_at ile.';

COMMENT ON COLUMN public.email_deliveries.recipient_hmac IS
  'HMAC-SHA256(SIGNUP_HMAC_PEPPER, ''email:'' || kanonik adres), hex. Kanonik: küçük harf, yerel kısımda +etiket atılır, gmail.com/googlemail.com''da noktalar atılır (sınır atlatmaya karşı). Yalnız alıcı başına sınır (K6.5) için; pepper rotasyonunda eski satırlar eşleşmez (kabul).';

COMMENT ON COLUMN public.email_deliveries.error_code IS
  'Kapalı küme (shared-types EmailErrorCodeSchema); sağlayıcının ham yanıtı ASLA yazılmaz (K6.4).';

-- === Migration içi doğrulama (075 deseni) ===
-- Grantor uyuşmazlığında REVOKE SESSİZCE hiçbir şey yapmaz (ADR-054 bulgu j);
-- son durum burada ölçülür, sapma varsa RAISE (partinin tamamı geri alınır).
DO $$
DECLARE
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    expected := CASE r
      WHEN 'app_tenant'  THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN 'cron_purger' THEN ARRAY['SELECT', 'DELETE']
      WHEN 'app_admin'   THEN ARRAY['SELECT']
      ELSE ARRAY[]::TEXT[]
    END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.email_deliveries', p) <> (p = ANY (expected)) THEN
        ihlal := ihlal || format('%s public.email_deliveries üzerinde %s yetkisi %s', r, p,
          CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, 'public.email_deliveries', p) THEN
        ihlal := ihlal || format('%s public.email_deliveries üzerinde kolon düzeyi %s yetkisine sahip', r, p);
      END IF;
    END LOOP;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_class c
     WHERE c.oid = 'public.email_deliveries'::regclass AND c.relrowsecurity
  ) THEN
    ihlal := ihlal || 'public.email_deliveries RLS açık (ADR-056 K3.2 RLS''siz platform tablosu der)'::TEXT;
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-056: teslim defteri şeması beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
