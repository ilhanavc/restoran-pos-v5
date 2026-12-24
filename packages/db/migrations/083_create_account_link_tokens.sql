-- 083_create_account_link_tokens.sql
-- rollback-compat: additive
--
-- ADR-061 K4 (Accepted 2026-12-24) — e-postayla gönderilen hesap bağlantıları:
-- şifre sıfırlama (`password_reset`, 1 saat) ve yönetici e-posta değişikliği
-- (`email_change`, 24 saat).
--
-- ADR-049 sınıfı: ADDITIVE (yeni tablo; mevcut hiçbir kod yolu okumaz/yazmaz)
-- → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3). Forward-only (ADR-003 §15),
-- idempotent (ADR-003 §16). Geri alma: önce KOD; tablo BIRAKILIR.
--
-- 🔒 SIR: belirtecin yalnız SHA-256 özeti durur; düz hâli yalnız e-postadaki
-- bağlantının `#` parçasındadır. `new_email` kişisel veridir: satır tüketilince
-- ya da süresi dolunca (gece temizliği) SİLİNİR.
--
-- 🔑 YETKİ: tenant tablosu → force-RLS, komut başına politika (073 deseni).
-- `app_tenant` yeni isteği eskisinin üstüne yazar (UPDATE) ve tüketirken siler
-- (DELETE). `cron_purger` SELECT + DELETE. `app_admin` / `app_signup` HİÇ.
-- `ops_readonly` (082) bilinçli olarak yetki almaz.
--
-- 🔒 KİLİT PROFİLİ: yalnız yeni tablo + `tenants` ve `users`'a FK (SHARE ROW
-- EXCLUSIVE, kısa; tablo boş olduğundan doğrulama taraması yok).

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.account_link_tokens (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL,
  purpose    TEXT        NOT NULL
    CONSTRAINT account_link_tokens_purpose_check
    CHECK (purpose IN ('password_reset', 'email_change')),
  token_hash TEXT        NOT NULL
    CONSTRAINT account_link_tokens_token_hash_key UNIQUE
    CONSTRAINT account_link_tokens_token_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  new_email  TEXT        NULL
    CONSTRAINT account_link_tokens_new_email_length
    CHECK (char_length(new_email) <= 254),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT account_link_tokens_new_email_only_for_change
    CHECK ((purpose = 'email_change') = (new_email IS NOT NULL)),
  -- Kullanıcı + amaç başına TEK canlı bağlantı: yenisi eskisini geçersiz kılar.
  CONSTRAINT account_link_tokens_user_purpose_key UNIQUE (tenant_id, user_id, purpose),
  CONSTRAINT account_link_tokens_user_id_tenant_id_fkey
    FOREIGN KEY (user_id, tenant_id) REFERENCES public.users (id, tenant_id) ON DELETE CASCADE
);

ALTER TABLE public.account_link_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_link_tokens FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS account_link_tokens_tenant_select ON public.account_link_tokens;
DROP POLICY IF EXISTS account_link_tokens_tenant_insert ON public.account_link_tokens;
DROP POLICY IF EXISTS account_link_tokens_tenant_update ON public.account_link_tokens;
DROP POLICY IF EXISTS account_link_tokens_tenant_delete ON public.account_link_tokens;

CREATE POLICY account_link_tokens_tenant_select ON public.account_link_tokens
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY account_link_tokens_tenant_insert ON public.account_link_tokens
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY account_link_tokens_tenant_update ON public.account_link_tokens
  FOR UPDATE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY account_link_tokens_tenant_delete ON public.account_link_tokens
  FOR DELETE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- 000_init varsayılanları app_tenant'a SIUD, app_admin'e SELECT verir → önce REVOKE.
REVOKE ALL ON public.account_link_tokens FROM app_tenant;
REVOKE ALL ON public.account_link_tokens FROM app_admin;
REVOKE ALL ON public.account_link_tokens FROM app_signup;
REVOKE ALL ON public.account_link_tokens FROM cron_purger;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.account_link_tokens TO app_tenant;
GRANT SELECT, DELETE ON public.account_link_tokens TO cron_purger;

COMMENT ON TABLE public.account_link_tokens IS
  'ADR-061 K4: e-postayla gönderilen tek kullanımlık hesap bağlantıları (şifre sıfırlama, yönetici e-posta değişikliği). Tüketilen ve süresi dolan satır silinir; iz audit_logs''tadır.';
COMMENT ON COLUMN public.account_link_tokens.token_hash IS
  'SHA-256 hex — sunulan dizgenin TAMAMI (`pr1_`/`ec1_` + tenant + sır). Düz belirteç hiçbir yerde saklanmaz, log''a yazılmaz.';

-- === Migration içi doğrulama (077 deseni) ===
-- Grantor uyuşmazlığında REVOKE SESSİZCE hiçbir şey yapmaz; katalog bekçisi RLS'li
-- tabloda bunu görmez → son durum burada ölçülür, sapma varsa RAISE.
DO $$
DECLARE
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'ops_readonly'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    expected := CASE r
      WHEN 'app_tenant'  THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      WHEN 'cron_purger' THEN ARRAY['SELECT', 'DELETE']
      ELSE ARRAY[]::TEXT[]
    END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.account_link_tokens', p) <> (p = ANY (expected)) THEN
        ihlal := ihlal || format('%s üzerinde %s yetkisi %s', r, p,
          CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, 'public.account_link_tokens', p) THEN
        ihlal := ihlal || format('%s kolon düzeyi %s yetkisine sahip', r, p);
      END IF;
    END LOOP;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-061: account_link_tokens yetkileri beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
