-- 084_create_two_step_sign_in.sql
-- rollback-compat: additive
--
-- ADR-062 K4 (Accepted 2026-12-24) — isteğe bağlı iki adımlı giriş: ayar kolonu,
-- giriş/açma denemeleri (e-postayla giden 6 haneli kod) ve güvenilir cihazlar.
--
-- ADR-049 sınıfı: ADDITIVE (NULL kabul eden yeni kolon + iki yeni tablo; mevcut
-- hiçbir kod yolu okumaz/yazmaz) → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3).
-- Forward-only (ADR-003 §15), idempotent (§16). Geri alma: önce KOD; eski sürüm
-- ayarı tanımaz → ayarı açık yöneticiye o sürede yalnız şifre sorulur. Eski sürüm
-- şifre değişince güvenilir cihazları da silmez → yeniden ileri geçmeden önce
-- `DELETE FROM trusted_devices` (deploy.md §11.3).
--
-- 🔒 SIR: belirteçlerin yalnız SHA-256 özeti durur. 6 haneli kodun yalın özeti
-- saniyede çözülürdü → `code_hash` = SHA-256(belirteç || ':' || kod); belirteç
-- yalnız istemcidedir. Düz kod hiçbir yerde saklanmaz.
--
-- Deneme satırı kullanılınca SİLİNMEZ, `consumed_at` yazılır: kullanıcı başına
-- gönderim sınırı (5/sa, 15/gün, K6) bu satırlardan sayılır → yeniden başlatmayla
-- sıfırlanmaz. Alıcı ve işletme tavanları `email_deliveries`'ten sayılır.
-- Gece temizliği 24 saati geçeni siler.
--
-- 🔑 YETKİ: tenant tabloları → force-RLS, komut başına politika (073/083 deseni).
-- `app_admin` / `app_signup` / `ops_readonly` HİÇ; `users.two_step_enabled_at`
-- da `ops_readonly`'ye verilmez (082 kolon listesi).
--
-- 🔒 KİLİT PROFİLİ: `users`'a varsayılansız NULL kolon = yalnız katalog
-- (ACCESS EXCLUSIVE, anlık); yeni tabloların FK'leri kısa SHARE ROW EXCLUSIVE.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS two_step_enabled_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS public.login_challenges (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id        UUID        NOT NULL,
  purpose        TEXT        NOT NULL
    CONSTRAINT login_challenges_purpose_check CHECK (purpose IN ('login', 'enable')),
  challenge_hash TEXT        NOT NULL
    CONSTRAINT login_challenges_challenge_hash_key UNIQUE
    CONSTRAINT login_challenges_challenge_hash_format CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  code_hash      TEXT        NOT NULL
    CONSTRAINT login_challenges_code_hash_format CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  attempts       INTEGER     NOT NULL DEFAULT 0
    CONSTRAINT login_challenges_attempts_check CHECK (attempts >= 0),
  resends        INTEGER     NOT NULL DEFAULT 0
    CONSTRAINT login_challenges_resends_check CHECK (resends BETWEEN 0 AND 2),
  expires_at     TIMESTAMPTZ NOT NULL,
  consumed_at    TIMESTAMPTZ NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT login_challenges_user_id_tenant_id_fkey
    FOREIGN KEY (user_id, tenant_id) REFERENCES public.users (id, tenant_id) ON DELETE CASCADE
);
-- Gönderim sınırı sayımı ve users → satır CASCADE'i.
CREATE INDEX IF NOT EXISTS login_challenges_user_created_idx
  ON public.login_challenges (tenant_id, user_id, created_at);

CREATE TABLE IF NOT EXISTS public.trusted_devices (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL,
  token_hash TEXT        NOT NULL
    CONSTRAINT trusted_devices_token_hash_key UNIQUE
    CONSTRAINT trusted_devices_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT trusted_devices_user_id_tenant_id_fkey
    FOREIGN KEY (user_id, tenant_id) REFERENCES public.users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS trusted_devices_user_idx
  ON public.trusted_devices (tenant_id, user_id);

ALTER TABLE public.login_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_challenges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS login_challenges_tenant_select ON public.login_challenges;
CREATE POLICY login_challenges_tenant_select ON public.login_challenges
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS login_challenges_tenant_insert ON public.login_challenges;
CREATE POLICY login_challenges_tenant_insert ON public.login_challenges
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS login_challenges_tenant_update ON public.login_challenges;
CREATE POLICY login_challenges_tenant_update ON public.login_challenges
  FOR UPDATE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS login_challenges_tenant_delete ON public.login_challenges;
CREATE POLICY login_challenges_tenant_delete ON public.login_challenges
  FOR DELETE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

REVOKE ALL ON public.login_challenges FROM app_tenant;
REVOKE ALL ON public.login_challenges FROM app_admin;
REVOKE ALL ON public.login_challenges FROM app_signup;
REVOKE ALL ON public.login_challenges FROM cron_purger;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.login_challenges TO app_tenant;
GRANT SELECT, DELETE ON public.login_challenges TO cron_purger;

ALTER TABLE public.trusted_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trusted_devices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS trusted_devices_tenant_select ON public.trusted_devices;
CREATE POLICY trusted_devices_tenant_select ON public.trusted_devices
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS trusted_devices_tenant_insert ON public.trusted_devices;
CREATE POLICY trusted_devices_tenant_insert ON public.trusted_devices
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS trusted_devices_tenant_update ON public.trusted_devices;
CREATE POLICY trusted_devices_tenant_update ON public.trusted_devices
  FOR UPDATE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS trusted_devices_tenant_delete ON public.trusted_devices;
CREATE POLICY trusted_devices_tenant_delete ON public.trusted_devices
  FOR DELETE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

REVOKE ALL ON public.trusted_devices FROM app_tenant;
REVOKE ALL ON public.trusted_devices FROM app_admin;
REVOKE ALL ON public.trusted_devices FROM app_signup;
REVOKE ALL ON public.trusted_devices FROM cron_purger;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.trusted_devices TO app_tenant;
GRANT SELECT, DELETE ON public.trusted_devices TO cron_purger;

COMMENT ON COLUMN public.users.two_step_enabled_at IS
  'ADR-062: iki adımlı giriş açıksa açıldığı an, kapalıysa NULL. Yalnız yönetici kendi hesabı için açar.';
COMMENT ON TABLE public.login_challenges IS
  'ADR-062 K2: e-postayla gönderilen 6 haneli kodun beklendiği giriş (login) ya da ayar açma (enable) denemesi; 10 dakika, 5 yanlış. Satırlar gönderim sınırı için 24 saat durur.';
COMMENT ON TABLE public.trusted_devices IS
  'ADR-062 K2.5: "bu cihazda 30 gün sorma" belirteçleri (yalnız SHA-256 özet). Şifre, e-posta ya da rol değişince ve ayar kapanınca silinir.';

-- === Migration içi doğrulama (077/083 deseni) — etkisiz kalan REVOKE sessizdir ===
DO $$
DECLARE
  t        TEXT;
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH t IN ARRAY ARRAY['public.login_challenges', 'public.trusted_devices'] LOOP
    FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'ops_readonly'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      expected := CASE r
        WHEN 'app_tenant'  THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        WHEN 'cron_purger' THEN ARRAY['SELECT', 'DELETE']
        ELSE ARRAY[]::TEXT[]
      END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) <> (p = ANY (expected)) THEN
          ihlal := ihlal || format('%s: %s üzerinde %s yetkisi %s', r, t, p,
            CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s: %s üzerinde kolon düzeyi %s yetkisi var', r, t, p);
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_readonly')
     AND has_column_privilege('ops_readonly', 'public.users', 'two_step_enabled_at', 'SELECT') THEN
    ihlal := ihlal || 'ops_readonly users.two_step_enabled_at okuyabiliyor'::TEXT;
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-062: yetkiler beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
