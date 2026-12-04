-- 079_create_signup_schema.sql
-- rollback-compat: additive
--
-- ADR-055 K3 (Accepted 2026-12-01; Amd 2026-12-03 ADR-057) — self-servis kayıt
-- şeması. PR-1 (yalnız şema + iki SECURITY DEFINER fonksiyon). Yeni rol
-- `app_signup` (NOLOGIN; LOGIN + parola PR-6'da ops), üç RLS'siz platform
-- tablosu ve kaydın TEK yazma yolu:
--   · `signup_request_create(...)` → başvuruyu kaydeder ya da ret nedenini döner.
--   · `signup_complete(...)`       → e-posta doğrulanınca işletmeyi TEK
--                                    transaction'da açar.
--
-- ADR-049 sınıfı: ADDITIVE (yeni rol + tablolar + fonksiyonlar; mevcut hiçbir kod
-- yolu okumaz/yazmaz/çağırmaz, kayıt uçları PR-2'de ve bayrak kapalı) → ayrı
-- geri-alma dosyası YAZILMAZ (ADR-049 K3). Forward-only (ADR-003 §15),
-- idempotent (ADR-003 §16). Geri alma: önce KOD (`pos-release rollback`) — eski
-- sürüm bunların hiçbirini kullanmaz; hepsi BIRAKILIR.
--
-- 🔑 YETKİ (ADR-055 K3.1/K3.6, ADR-054 "S1'e bağlayıcı kısıt"): `app_tenant`
-- `tenants`'a yazamaz ve yazamayacak. Yazma yalnız iki fonksiyonun içinde; onları
-- yalnız `app_signup` EXECUTE edebilir ve o rolün HİÇBİR tablo yetkisi yoktur.
-- Üç tabloda (000_init varsayılanları app_tenant'a SIUD, app_admin'e SELECT
-- verdiği için her rolde önce REVOKE ALL):
--   · `app_tenant` / `app_signup` / `app_admin` → HİÇ (düz e-posta + şifre özeti).
--   · `cron_purger` → SELECT + DELETE (süresi dolanı silmek, PR-2 temizlik görevi);
--     `signup_fingerprints`'te ek olarak YALNIZ `ip_hmac` kolonunda UPDATE
--     (K6.3: IP özeti 30 günde NULL'lanır, e-posta özeti 24 ay kalır — ADR'nin
--     "SELECT + DELETE"inden bu kolon yetkisi kadar sapma, uygulama notunda).
--
-- 🔒 KİŞİSEL VERİ: düz e-posta yalnız `signup_requests`'te, en çok 24 saat
-- (doğrulanınca satır silinir). Tekrar tespiti yalnız HMAC özetleriyle (K6.2):
-- `'email:'` / `'ip:'` önekli HMAC-SHA256(SIGNUP_HMAC_PEPPER, …), hex. Düz IP YOK.
-- Davet kodu yalnız SHA-256 özetiyle.
--
-- 🔑 FONKSİYON SAHİBİ: 075 `lock_subscription()` deseni — prod'da `migrator`;
-- CI/yerelde `migrator` BYPASSRLS ise ona devredilir, değilse `postgres` kalır.
-- Sahip force-RLS'li `users`/`audit_logs`'a tenant bağlamı olmadan yazar → sahibin
-- RLS'i aşması ŞART (aşamıyorsa INSERT'ler WITH CHECK'e takılır; doğrulama bloğu
-- sahibi ölçer).
--
-- 🔒 KİLİT PROFİLİ: yeni tablolar + fonksiyonlar; mevcut tablolara FK ya da DDL
-- yok. Sipariş/baskı yolları etkilenmez. `SET LOCAL` tek tx'te sonraki
-- migration'lara sızar → dosya sonunda `RESET` (068 dersi).

SET LOCAL lock_timeout = '3s';

-- === Rol (ADR-055 K3.1; 000_init rol deseni) ===
-- NOBYPASSRLS açıkça: rol bir gün yanlışlıkla BYPASSRLS ile yaratılmış olsa da
-- doğrulama bloğu RAISE eder (aşağıda).
-- Önce varlık sorgusu (prod'da rol yok, `migrator` CREATEROLE taşır — 2026-12-04
-- ölçümü); EXCEPTION dalı yalnız eş zamanlı iki migrate yarışına karşı.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_signup') THEN
    CREATE ROLE app_signup NOLOGIN NOBYPASSRLS;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 077/078 rol yokken bu REVOKE'ları atladı; varsayılan yetkiler app_signup'a bir
-- şey vermez ama durum ölçülür (aşağıdaki doğrulama), varsayılmaz.
REVOKE ALL ON public.email_deliveries FROM app_signup;
REVOKE ALL ON public.legal_acceptances FROM app_signup;
REVOKE ALL ON public.legal_document_versions FROM app_signup;

-- === signup_requests — bekleyen başvuru (K1, 24 saat) ===
CREATE TABLE IF NOT EXISTS public.signup_requests (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Kullanıcının yazdığı adres, yalnız küçük harf (K5.4: giriş kimliği budur;
  -- normalize biçim yalnız `email_hmac`'in girdisi).
  email         TEXT        NOT NULL
    CONSTRAINT signup_requests_email_format
    CHECK (
      char_length(email) <= 254
      AND email = lower(email)
      AND email ~ '^[!-~]+$'
      AND email ~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+\.[^[:space:][:cntrl:]@]+$'
    ),
  password_hash TEXT        NOT NULL
    CONSTRAINT signup_requests_password_hash_format
    CHECK (password_hash ~ '^\$2[aby]\$1[0-4]\$[./A-Za-z0-9]{53}$'),
  tenant_name   TEXT        NOT NULL
    CONSTRAINT signup_requests_tenant_name_format
    CHECK (
      char_length(tenant_name) BETWEEN 1 AND 80
      AND btrim(tenant_name) <> ''
      AND tenant_name !~ '[[:cntrl:]]'
      -- Görünmez / yön değiştiren Unicode (fişte ve ops ekranında aldatıcı ad).
      AND tenant_name !~ '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]'
    ),
  -- ADR-057 K6.1: tam iki öğe {kind, version, sha256}; şekli fonksiyon denetler.
  consents      JSONB       NOT NULL
    CONSTRAINT signup_requests_consents_shape
    CHECK (CASE WHEN jsonb_typeof(consents) = 'array' THEN jsonb_array_length(consents) = 2 ELSE false END),
  email_hmac    TEXT        NOT NULL
    CONSTRAINT signup_requests_email_hmac_format
    CHECK (email_hmac ~ '^[0-9a-f]{64}$'),
  ip_hmac       TEXT        NOT NULL
    CONSTRAINT signup_requests_ip_hmac_format
    CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  -- Doğrulama bağlantısı belirtecinin SHA-256 özeti (ADR-056 K4.2: düz belirteç
  -- asla diske yazılmaz).
  token_hash    TEXT        NOT NULL
    CONSTRAINT signup_requests_token_hash_key UNIQUE
    CONSTRAINT signup_requests_token_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  invite_hash   TEXT        NULL
    CONSTRAINT signup_requests_invite_hash_format
    CHECK (invite_hash ~ '^[0-9a-f]{64}$'),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  CONSTRAINT signup_requests_expires_24h
    CHECK (expires_at = created_at + interval '24 hours')
);

-- K1.5: aynı e-postanın bekleyen başvurusu yenisiyle silinir.
CREATE INDEX IF NOT EXISTS signup_requests_email_hmac_idx
  ON public.signup_requests (email_hmac);

-- === signup_fingerprints — tekrar deneme tespiti (K6) ===
CREATE TABLE IF NOT EXISTS public.signup_fingerprints (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email_hmac TEXT        NOT NULL
    CONSTRAINT signup_fingerprints_email_hmac_format
    CHECK (email_hmac ~ '^[0-9a-f]{64}$'),
  -- 30 günde NULL'lanır (K6.3); e-posta özeti 24 ay kalır.
  ip_hmac    TEXT        NULL
    CONSTRAINT signup_fingerprints_ip_hmac_format
    CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  -- FK YOK (K6.4): işletme silinse de özet süresi dolana dek kalır.
  tenant_id  UUID        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS signup_fingerprints_email_hmac_idx
  ON public.signup_fingerprints (email_hmac);
CREATE INDEX IF NOT EXISTS signup_fingerprints_ip_hmac_created_idx
  ON public.signup_fingerprints (ip_hmac, created_at);

-- === signup_invites — davetli pilot (K9, K5.2) ===
-- Satırı yalnız ops betiği (`migrator`, PR-6) yazar; kullanım işaretini
-- `signup_complete` koyar.
CREATE TABLE IF NOT EXISTS public.signup_invites (
  invite_hash    TEXT        PRIMARY KEY
    CONSTRAINT signup_invites_invite_hash_format
    CHECK (invite_hash ~ '^[0-9a-f]{64}$'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ NULL,
  -- FK YOK: davetin kullanıldığı kanıtı işletmeden bağımsız kalır.
  used_tenant_id UUID        NULL,
  CONSTRAINT signup_invites_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT signup_invites_used_fields
    CHECK ((used_at IS NULL) = (used_tenant_id IS NULL))
);

-- === Yetkiler — RLS bilinçli olarak YOK (K3.6), güvence yetki düzeyinde ===
REVOKE ALL ON public.signup_requests FROM app_tenant;
REVOKE ALL ON public.signup_requests FROM app_admin;
REVOKE ALL ON public.signup_requests FROM app_signup;
REVOKE ALL ON public.signup_requests FROM cron_purger;
GRANT SELECT, DELETE ON public.signup_requests TO cron_purger;

REVOKE ALL ON public.signup_fingerprints FROM app_tenant;
REVOKE ALL ON public.signup_fingerprints FROM app_admin;
REVOKE ALL ON public.signup_fingerprints FROM app_signup;
REVOKE ALL ON public.signup_fingerprints FROM cron_purger;
GRANT SELECT, DELETE ON public.signup_fingerprints TO cron_purger;
GRANT UPDATE (ip_hmac) ON public.signup_fingerprints TO cron_purger;

REVOKE ALL ON public.signup_invites FROM app_tenant;
REVOKE ALL ON public.signup_invites FROM app_admin;
REVOKE ALL ON public.signup_invites FROM app_signup;
REVOKE ALL ON public.signup_invites FROM cron_purger;
GRANT SELECT, DELETE ON public.signup_invites TO cron_purger;

COMMENT ON TABLE public.signup_requests IS
  'ADR-055 K1/K3: bekleyen kayıt başvurusu, 24 saat (expires_at). Düz e-posta + bcrypt özeti yalnız burada; doğrulanınca signup_complete satırı siler. Yazma yalnız signup_request_create/signup_complete (SECURITY DEFINER). RLS YOK: cron_purger SELECT/DELETE, diğer roller hiç.';

COMMENT ON TABLE public.signup_fingerprints IS
  'ADR-055 K6: tekrar deneme tespiti — e-posta özeti 24 ay, IP özeti 30 gün (cron_purger ip_hmac''ı NULL''lar). Düz e-posta/IP YOK. tenant_id FK''siz (K6.4). RLS YOK: cron_purger SELECT/DELETE + UPDATE(ip_hmac), diğer roller hiç.';

COMMENT ON TABLE public.signup_invites IS
  'ADR-055 K9/K5.2: davetli pilot için tek kullanımlık davet kodunun SHA-256 özeti. Üretim ops betiğiyle (migrator); kullanım işaretini signup_complete koyar. RLS YOK: cron_purger SELECT/DELETE, diğer roller hiç.';

COMMENT ON COLUMN public.signup_fingerprints.email_hmac IS
  'HMAC-SHA256(SIGNUP_HMAC_PEPPER, ''email:'' || normalize adres), hex — ADR-056 recipient_hmac ile aynı tanım.';

COMMENT ON COLUMN public.signup_fingerprints.ip_hmac IS
  'HMAC-SHA256(SIGNUP_HMAC_PEPPER, ''ip:'' || IP), hex; 30 gün sonra NULL (K6.3).';

-- === İşletme kodu eki (K2.1) ===
-- Ayrı fonksiyon: çakışma döngüsü testte bu fonksiyon geri alınan bir işlemde
-- sabit değer döndürecek biçimde değiştirilerek sınanır. Sır değil (kod herkese
-- gösterilir) → `random()` yeterli. SECURITY INVOKER; EXECUTE yalnız sahibinde.
CREATE OR REPLACE FUNCTION public.signup_slug_suffix()
RETURNS text
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT string_agg(
           substr('abcdefghijklmnopqrstuvwxyz0123456789', 1 + floor(random() * 36)::integer, 1),
           '')
    FROM generate_series(1, 4)
$fn$;

REVOKE EXECUTE ON FUNCTION public.signup_slug_suffix() FROM PUBLIC;

-- === signup_request_create — başvuru (K3.2 + ADR-057 K6.2) ===
-- Parametreleri KENDİSİ doğrular (K3.5; API'nin zod'una güvenmez) → ihlal RAISE
-- 22023. Beklenen retler RAISE değil, `outcome` metni (sıra önemli):
--   email_trial_used · ip_quota · invite_invalid · consent_stale · ok
-- Aynı e-postanın eş zamanlı iki başvurusu danışma kilidiyle sıraya girer; K1.5
-- (yenisi eskisini geçersiz kılar) yarışta da tek bekleyen satır bırakır.
CREATE OR REPLACE FUNCTION public.signup_request_create(
  p_email         text,
  p_password_hash text,
  p_tenant_name   text,
  p_consents      jsonb,
  p_email_hmac    text,
  p_ip_hmac       text,
  p_token_hash    text,
  p_invite_hash   text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_item     jsonb;
  v_ip_count integer;
  v_current  integer;
BEGIN
  IF p_email IS NULL OR char_length(p_email) > 254 OR p_email <> lower(p_email)
     OR p_email !~ '^[!-~]+$'
     OR p_email !~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+\.[^[:space:][:cntrl:]@]+$' THEN
    RAISE EXCEPTION 'signup_request_create: e-posta biçimi geçersiz' USING ERRCODE = '22023';
  END IF;
  IF p_password_hash IS NULL OR p_password_hash !~ '^\$2[aby]\$1[0-4]\$[./A-Za-z0-9]{53}$' THEN
    RAISE EXCEPTION 'signup_request_create: şifre özeti bcrypt biçiminde değil (maliyet 10-14)' USING ERRCODE = '22023';
  END IF;
  IF p_tenant_name IS NULL OR char_length(p_tenant_name) NOT BETWEEN 1 AND 80
     OR btrim(p_tenant_name) = '' OR p_tenant_name ~ '[[:cntrl:]]'
     OR p_tenant_name ~ '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]' THEN
    RAISE EXCEPTION 'signup_request_create: işletme adı 1-80 karakter olmalı, kontrol ya da görünmez karakter içeremez' USING ERRCODE = '22023';
  END IF;
  IF p_email_hmac IS NULL OR p_email_hmac !~ '^[0-9a-f]{64}$'
     OR p_ip_hmac IS NULL OR p_ip_hmac !~ '^[0-9a-f]{64}$'
     OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR (p_invite_hash IS NOT NULL AND p_invite_hash !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'signup_request_create: özet biçimi geçersiz (64 küçük harf hex)' USING ERRCODE = '22023';
  END IF;
  -- ADR-057 K6.1: tam 2 öğe, türler farklı, anahtar kümesi birebir, ≤ 1 KB.
  -- CASE, OR DEĞİL: SQL OR'un değerlendirme sırası garanti değil; dizi olmayan
  -- girdide jsonb_array_length / object olmayanda jsonb_object_keys hata verirdi.
  IF (CASE WHEN p_consents IS NULL OR jsonb_typeof(p_consents) <> 'array' THEN true
           ELSE jsonb_array_length(p_consents) <> 2 OR octet_length(p_consents::text) > 1024
      END) THEN
    RAISE EXCEPTION 'signup_request_create: onay listesi tam iki öğe olmalı (≤ 1 KB)' USING ERRCODE = '22023';
  END IF;
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_consents) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'signup_request_create: onay öğesi {kind, version, sha256} biçiminde değil' USING ERRCODE = '22023';
    END IF;
    IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_item) AS k)
          <> ARRAY['kind', 'sha256', 'version']
       OR jsonb_typeof(v_item -> 'kind') <> 'string'
       OR jsonb_typeof(v_item -> 'version') <> 'string'
       OR jsonb_typeof(v_item -> 'sha256') <> 'string'
       OR (v_item ->> 'kind') NOT IN ('terms', 'privacy_notice')
       OR (v_item ->> 'version') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\.[0-9]+)?$'
       OR (v_item ->> 'sha256') !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'signup_request_create: onay öğesi {kind, version, sha256} biçiminde değil' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF (SELECT count(DISTINCT e ->> 'kind') FROM jsonb_array_elements(p_consents) AS e) <> 2 THEN
    RAISE EXCEPTION 'signup_request_create: onay türleri farklı olmalı' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('signup_request:' || p_email_hmac, 0));

  -- K6.1 (i) sert: doğrulanmış bir e-postayla 24 ayda bir deneme.
  IF EXISTS (
    SELECT 1 FROM public.signup_fingerprints f
     WHERE f.email_hmac = p_email_hmac
       AND f.created_at > now() - interval '24 months'
  ) THEN
    RETURN 'email_trial_used';
  END IF;

  -- K6.1 (ii) yumuşak: aynı IP'den 30 günde 3 tamamlanmış kayıt geçer, 4.'sü ret.
  SELECT count(*)::integer INTO v_ip_count
    FROM public.signup_fingerprints f
   WHERE f.ip_hmac = p_ip_hmac
     AND f.created_at > now() - interval '30 days';
  IF v_ip_count >= 3 THEN
    RETURN 'ip_quota';
  END IF;

  IF p_invite_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.signup_invites i
     WHERE i.invite_hash = p_invite_hash
       AND i.used_at IS NULL
       AND i.expires_at > now()
  ) THEN
    RETURN 'invite_invalid';
  END IF;

  -- ADR-057 K6.2: her öğe kütüğün GÜNCEL satırıyla birebir eşleşmeli.
  SELECT count(*)::integer INTO v_current
    FROM jsonb_array_elements(p_consents) AS e
    JOIN public.legal_document_versions v
      ON v.document_kind = e ->> 'kind'
     AND v.document_version = e ->> 'version'
     AND v.content_sha256 = e ->> 'sha256'
     AND v.superseded_at IS NULL;
  IF v_current <> 2 THEN
    RETURN 'consent_stale';
  END IF;

  -- K1.5: aynı e-postanın bekleyen başvurusu geçersiz olur (tek geçerli bağlantı).
  DELETE FROM public.signup_requests r WHERE r.email_hmac = p_email_hmac;

  INSERT INTO public.signup_requests (
    email, password_hash, tenant_name, consents, email_hmac, ip_hmac,
    token_hash, invite_hash, created_at, expires_at
  ) VALUES (
    p_email, p_password_hash, p_tenant_name, p_consents, p_email_hmac, p_ip_hmac,
    p_token_hash, p_invite_hash, now(), now() + interval '24 hours'
  );
  RETURN 'ok';
END;
$fn$;

-- === signup_complete — işletmeyi aç (K3.3 + ADR-057 K6.3) ===
-- Tek transaction; YALNIZ INSERT (mevcut tenants/users/abonelik satırı
-- güncellenmez; tek UPDATE davet satırının kullanım işareti). Beklenen durumlar
-- (belirteç yok / süresi geçmiş / e-posta yarışta kullanılmış / davet geçersiz)
-- 0 satır döner; beklenmeyen her şey RAISE → bütün kayıt geri alınır.
-- Yazıcı / Caller ID anahtarı YAZILMAZ (K10).
CREATE OR REPLACE FUNCTION public.signup_complete(
  p_token_hash    text,
  p_trial_ends_at timestamptz
)
RETURNS TABLE (tenant_id uuid, slug text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_now       timestamptz := now();
  v_req       public.signup_requests%ROWTYPE;
  v_invite    public.signup_invites%ROWTYPE;
  v_tenant_id uuid := gen_random_uuid();
  v_user_id   uuid := gen_random_uuid();
  v_base      text;
  v_slug      text;
  v_attempt   integer := 0;
  v_inserted  boolean := false;
  v_item      jsonb;
BEGIN
  -- Gün kuralı TS'te tek kaynak (`shared-domain` trialEndsAt); burada yalnız aralık.
  IF p_trial_ends_at IS NULL
     OR p_trial_ends_at <= v_now + interval '14 days'
     OR p_trial_ends_at > v_now + interval '16 days' THEN
    RAISE EXCEPTION 'signup_complete: deneme bitişi (%) beklenen aralıkta değil (now()+14 gün < x ≤ now()+16 gün)', p_trial_ends_at
      USING ERRCODE = '22023';
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'signup_complete: belirteç özeti biçimi geçersiz' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_req
    FROM public.signup_requests r
   WHERE r.token_hash = p_token_hash
   FOR UPDATE;
  IF NOT FOUND OR v_req.expires_at <= v_now THEN
    RETURN;
  END IF;

  -- Yarış koruması: aynı e-postayla bu arada deneme açılmış.
  IF EXISTS (
    SELECT 1 FROM public.signup_fingerprints f
     WHERE f.email_hmac = v_req.email_hmac
       AND f.created_at > v_now - interval '24 months'
  ) THEN
    RETURN;
  END IF;

  IF v_req.invite_hash IS NOT NULL THEN
    SELECT * INTO v_invite
      FROM public.signup_invites i
     WHERE i.invite_hash = v_req.invite_hash
     FOR UPDATE;
    IF NOT FOUND OR v_invite.used_at IS NOT NULL OR v_invite.expires_at <= v_now THEN
      RETURN;
    END IF;
    UPDATE public.signup_invites i
       SET used_at = v_now, used_tenant_id = v_tenant_id
     WHERE i.invite_hash = v_req.invite_hash;
  END IF;

  -- K2.1 işletme kodu: Türkçe sadeleştirme → küçük harf → [a-z0-9-] → taban ≤ 27
  -- + '-' + 4 karakter ek = ≤ 32 (mig 068 `tenants_slug_format`). translate()
  -- lower()'dan ÖNCE: 'İ' locale'e göre 'i̇' (iki kod noktası) olurdu.
  v_base := lower(translate(v_req.tenant_name, 'ıİşŞğĞüÜöÖçÇâÂîÎûÛ', 'iissgguuooccaaiiuu'));
  v_base := btrim(regexp_replace(v_base, '[^a-z0-9]+', '-', 'g'), '-');
  v_base := btrim(left(v_base, 27), '-');
  IF v_base = '' THEN
    v_base := 'isletme';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    v_slug := v_base || '-' || public.signup_slug_suffix();
    BEGIN
      INSERT INTO public.tenants (id, name, slug)
      VALUES (v_tenant_id, v_req.tenant_name, v_slug);
      v_inserted := true;
    EXCEPTION WHEN unique_violation THEN
      v_inserted := false;
    END;
    EXIT WHEN v_inserted OR v_attempt >= 5;
  END LOOP;
  IF NOT v_inserted THEN
    RAISE EXCEPTION 'signup_complete: işletme kodu % denemede üretilemedi (taban %)', v_attempt, v_base;
  END IF;

  -- Saat dilimi kolon varsayılanı (Europe/Istanbul), K2 "sorulmayanlar".
  INSERT INTO public.tenant_settings (tenant_id) VALUES (v_tenant_id);

  INSERT INTO public.users (id, tenant_id, role, username, email, password_hash)
  VALUES (v_user_id, v_tenant_id, 'admin', 'admin', v_req.email, v_req.password_hash);

  INSERT INTO public.tenant_subscriptions (tenant_id, status, trial_ends_at)
  VALUES (v_tenant_id, 'trial', p_trial_ends_at);

  -- ADR-057 K6.3: kullanıcı satırından SONRA; sürüm kütükte HÂLÂ var olmalı
  -- (güncel olması aranmaz). Yoksa RAISE → bütün kayıt geri alınır.
  FOR v_item IN SELECT e FROM jsonb_array_elements(v_req.consents) AS e LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.legal_document_versions v
       WHERE v.document_kind = v_item ->> 'kind'
         AND v.document_version = v_item ->> 'version'
         AND v.content_sha256 = v_item ->> 'sha256'
    ) THEN
      RAISE EXCEPTION 'signup_complete: onaylanan metin sürümü kütükte yok (ADR-057 K6.3): % %',
        v_item ->> 'kind', v_item ->> 'version'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    INSERT INTO public.legal_acceptances (
      tenant_id, user_id, email_hmac, document_kind, document_version,
      content_sha256, accepted_at, ip_hmac, via
    ) VALUES (
      v_tenant_id, v_user_id, v_req.email_hmac, v_item ->> 'kind', v_item ->> 'version',
      v_item ->> 'sha256', v_req.created_at, v_req.ip_hmac, 'signup'
    );
  END LOOP;

  INSERT INTO public.signup_fingerprints (email_hmac, ip_hmac, tenant_id)
  VALUES (v_req.email_hmac, v_req.ip_hmac, v_tenant_id);

  -- Payload anahtarları `shared-domain/audit/allowed-keys.ts` ile aynı (testle
  -- kilitli). Kişisel veri yok. `trial_ends_at` TS `toISOString()` biçiminde.
  INSERT INTO public.audit_logs (
    id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload
  ) VALUES (
    gen_random_uuid(), v_tenant_id, v_user_id, 'tenant.created', 'tenant', v_tenant_id,
    jsonb_build_object(
      'via', 'signup',
      'mode', CASE WHEN v_req.invite_hash IS NULL THEN 'open' ELSE 'invite' END
    )
  ), (
    gen_random_uuid(), v_tenant_id, v_user_id, 'subscription.created', 'tenant_subscription', v_tenant_id,
    jsonb_build_object(
      'status', 'trial',
      'trial_ends_at', to_char(p_trial_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'via', 'signup'
    )
  );

  DELETE FROM public.signup_requests r WHERE r.id = v_req.id;

  RETURN QUERY SELECT v_tenant_id, v_slug;
END;
$fn$;

-- PostgreSQL yeni fonksiyona PUBLIC EXECUTE verir → önce geri al, sonra yalnız
-- `app_signup`'a ver (`app_tenant`'a, `cron_purger`'a YOK).
REVOKE EXECUTE ON FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) TO app_signup;
REVOKE EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) TO app_signup;

-- Sahiplik (075 deseni): prod'da zaten `migrator`; CI/yerelde ancak `migrator`
-- RLS'i aşabiliyorsa devredilir. Ek fonksiyonu sahibinin çağırabilmesi için
-- onun da sahibi aynı olmalı (PUBLIC EXECUTE yok).
DO $$
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    ALTER FUNCTION public.signup_slug_suffix() OWNER TO migrator;
    ALTER FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) OWNER TO migrator;
    ALTER FUNCTION public.signup_complete(text, timestamptz) OWNER TO migrator;
  END IF;
END
$$;

COMMENT ON FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) IS
  'ADR-055 K3.2 + ADR-057 K6.2: kayıt başvurusu. Parametreleri kendisi doğrular (ihlal 22023). outcome: email_trial_used | ip_quota | invite_invalid | consent_stale | ok. ok''ta aynı e-postanın bekleyen başvurusunu siler, yenisini yazar (24 saat). SECURITY DEFINER, search_path sabit (pg_temp en sonda), EXECUTE yalnız app_signup.';

COMMENT ON FUNCTION public.signup_complete(text, timestamptz) IS
  'ADR-055 K3.3 + ADR-057 K6.3: e-posta doğrulanınca işletmeyi tek transaction''da açar: tenants → tenant_settings → users (admin) → tenant_subscriptions (trial) → legal_acceptances ×2 → signup_fingerprints → audit_logs (tenant.created + subscription.created) → başvuru silinir. Yalnız INSERT (+ davet kullanım işareti). Belirteç yok/süresi geçmiş/yarış → 0 satır. Deneme bitişi now()+14 gün < x ≤ now()+16 gün değilse RAISE. SECURITY DEFINER, search_path sabit (pg_temp en sonda), EXECUTE yalnız app_signup.';

-- === Migration içi doğrulama (075/078 deseni) ===
-- Grantor uyuşmazlığında REVOKE SESSİZCE hiçbir şey yapmaz (ADR-054 bulgu j);
-- son durum burada ölçülür, sapma varsa RAISE (partinin tamamı geri alınır).
DO $$
DECLARE
  t        TEXT;
  r        TEXT;
  p        TEXT;
  fn       TEXT;
  fn_oid   OID;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  -- (1) Üç tablo: yetki kümesi birebir + RLS kapalı.
  FOREACH t IN ARRAY ARRAY['public.signup_requests', 'public.signup_fingerprints', 'public.signup_invites'] LOOP
    FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup'] LOOP
      expected := CASE WHEN r = 'cron_purger' THEN ARRAY['SELECT', 'DELETE'] ELSE ARRAY[]::TEXT[] END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) <> (p = ANY (expected)) THEN
          ihlal := ihlal || format('%s %s üzerinde %s yetkisi %s', r, t, p,
            CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        CONTINUE WHEN p = ANY (expected);
        -- K6.3 tek istisna: cron_purger signup_fingerprints.ip_hmac UPDATE (aşağıda ölçülür).
        CONTINUE WHEN r = 'cron_purger' AND t = 'public.signup_fingerprints' AND p = 'UPDATE';
        IF has_any_column_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde kolon düzeyi %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t::regclass AND c.relrowsecurity) THEN
      ihlal := ihlal || format('%s RLS açık (ADR-055 K3.6 RLS''siz platform tablosu der)', t);
    END IF;
  END LOOP;

  -- (2) cron_purger'ın kolon UPDATE'i YALNIZ ip_hmac'te.
  IF NOT has_column_privilege('cron_purger', 'public.signup_fingerprints', 'ip_hmac', 'UPDATE') THEN
    ihlal := ihlal || 'cron_purger public.signup_fingerprints.ip_hmac UPDATE yetkisine sahip değil (K6.3 30 gün temizliği)'::TEXT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.signup_fingerprints'::regclass
       AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'ip_hmac'
       AND has_column_privilege('cron_purger', 'public.signup_fingerprints', a.attname, 'UPDATE')
  ) THEN
    ihlal := ihlal || 'cron_purger public.signup_fingerprints üzerinde ip_hmac dışında bir kolonda UPDATE yetkisine sahip'::TEXT;
  END IF;

  -- (3) İki fonksiyon: SECURITY DEFINER, search_path birebir, EXECUTE yalnız app_signup.
  FOREACH fn IN ARRAY ARRAY[
    'public.signup_request_create(text, text, text, jsonb, text, text, text, text)',
    'public.signup_complete(text, timestamptz)'
  ] LOOP
    fn_oid := fn::regprocedure;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr
       WHERE pr.oid = fn_oid
         AND pr.prosecdef
         AND pr.proconfig = ARRAY['search_path=pg_catalog, public, pg_temp']
    ) THEN
      ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil (pg_catalog, public, pg_temp)', fn);
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc pr
       WHERE pr.oid = fn_oid
         AND (pr.proacl IS NULL OR EXISTS (
               SELECT 1 FROM aclexplode(pr.proacl) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))
    ) THEN
      ihlal := ihlal || format('%s PUBLIC''e EXECUTE açık', fn);
    END IF;
    IF NOT has_function_privilege('app_signup', fn_oid, 'EXECUTE') THEN
      ihlal := ihlal || format('app_signup %s çağıramıyor', fn);
    END IF;
    FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin'] LOOP
      IF has_function_privilege(r, fn_oid, 'EXECUTE') THEN
        ihlal := ihlal || format('%s %s çağırabiliyor', r, fn);
      END IF;
    END LOOP;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
       WHERE pr.oid = fn_oid
         AND (o.rolbypassrls OR o.rolsuper)
         AND o.rolname NOT IN ('app_tenant', 'cron_purger', 'app_admin', 'app_signup')
    ) THEN
      ihlal := ihlal || format('%s sahibi RLS''i aşamıyor ya da uygulama rolü', fn);
    END IF;
  END LOOP;

  -- Yardımcı ek fonksiyonu hiçbir uygulama rolü çağıramaz.
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup'] LOOP
    IF has_function_privilege(r, 'public.signup_slug_suffix()'::regprocedure, 'EXECUTE') THEN
      ihlal := ihlal || format('%s signup_slug_suffix() çağırabiliyor', r);
    END IF;
  END LOOP;

  -- (4) app_signup: giriş yok, RLS'i aşamaz, süper kullanıcı değil, başka role
  -- üye değil ve HİÇBİR tabloda / sequence'te yetkisi yok (K3 seçenek B).
  IF EXISTS (
    SELECT 1 FROM pg_roles ro
     WHERE ro.rolname = 'app_signup'
       AND (ro.rolcanlogin OR ro.rolbypassrls OR ro.rolsuper OR ro.rolcreaterole OR ro.rolcreatedb)
  ) THEN
    ihlal := ihlal || 'app_signup LOGIN/BYPASSRLS/SUPERUSER/CREATEROLE/CREATEDB taşıyor (NOLOGIN NOBYPASSRLS beklenir)'::TEXT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m JOIN pg_roles ro ON ro.oid = m.member
     WHERE ro.rolname = 'app_signup'
  ) THEN
    ihlal := ihlal || 'app_signup başka bir rolün üyesi (yetki miras alabilir)'::TEXT;
  END IF;
  FOR t IN
    SELECT format('%I.%I', n.nspname, c.relname)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname !~ '^pg_(toast|temp_)'
  LOOP
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege('app_signup', t, p) THEN
        ihlal := ihlal || format('app_signup %s üzerinde %s yetkisine sahip', t, p);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege('app_signup', t, p) AND NOT has_table_privilege('app_signup', t, p) THEN
        ihlal := ihlal || format('app_signup %s üzerinde kolon düzeyi %s yetkisine sahip', t, p);
      END IF;
    END LOOP;
  END LOOP;
  FOR t IN
    SELECT format('%I.%I', n.nspname, c.relname)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'S'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname !~ '^pg_(toast|temp_)'
  LOOP
    FOREACH p IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
      IF has_sequence_privilege('app_signup', t, p) THEN
        ihlal := ihlal || format('app_signup %s sequence''inde %s yetkisine sahip', t, p);
      END IF;
    END LOOP;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-055: kayıt şeması beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
