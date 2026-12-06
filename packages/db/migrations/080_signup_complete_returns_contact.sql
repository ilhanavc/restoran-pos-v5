-- 080_signup_complete_returns_contact.sql
-- rollback-compat: additive
--
-- ADR-055 PR-2 (uygulama notu) — `signup_complete()` artık açtığı işletmenin
-- kimliği ve kodunun yanında başvurunun **e-postasını** ve **işletme adını** da
-- döndürür: `RETURNS TABLE (tenant_id, slug, email, tenant_name)`.
-- Gerekçe: doğrulama ucu (`POST /signup/verify`) hoş geldin e-postasını
-- (`signup.welcome`, alıcı = kaydolan) ve ürün sahibi bildirimini
-- (`owner.newSignup`, ADR-055 Amd 2-2: işletme adı + kod + kaydolanın e-postası)
-- göndermek zorunda; `app_signup`'ın HİÇBİR tablo yetkisi yok (doğru) ve başvuru
-- satırı fonksiyonun içinde siliniyor → bilgiyi yalnız fonksiyon verebilir.
--
-- Dönüş tipi değiştiği için `CREATE OR REPLACE` yetmez → DROP + CREATE, tek
-- transaction (node-pg-migrate dosya başına tx). Gövde 079 ile BİREBİR aynı;
-- yalnız son `RETURN QUERY` satırı iki kolon ekler. Parametreler aynı → imza
-- `signup_complete(text, timestamptz)` değişmez (bekçi `securityDefinerFunctions`
-- satırı aynı kalır).
--
-- ADR-049 / ADR-047 K5.3 sınıfı: ADDITIVE — yayınlanmış hiçbir kod sürümü bu
-- fonksiyonu çağırmaz (kayıt uçları bu PR ile geliyor, bayrak kapalı); eski kod
-- yeni şemayla aynen çalışır. Ayrı geri-alma dosyası YAZILMAZ. İdempotent: her
-- koşum aynı son durumu üretir.
--
-- 🔑 DROP, 079'un uyguladığı her şeyi siler (sahip, ACL, yorum) → hepsi burada
-- YENİDEN uygulanır ve sonda ölçülür: SECURITY DEFINER · `search_path =
-- pg_catalog, public, pg_temp` (pg_temp EN SONDA) · PUBLIC EXECUTE geri alınır ·
-- EXECUTE yalnız `app_signup` · sahip `migrator` (075/079 devir bloğu) · sahip
-- RLS'i aşar.

SET LOCAL lock_timeout = '3s';

DROP FUNCTION IF EXISTS public.signup_complete(text, timestamptz);

-- === signup_complete — işletmeyi aç (K3.3 + ADR-057 K6.3) — gövde 079 ile aynı ===
CREATE FUNCTION public.signup_complete(
  p_token_hash    text,
  p_trial_ends_at timestamptz
)
RETURNS TABLE (tenant_id uuid, slug text, email text, tenant_name text)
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

  -- 080: + the address and name the business was opened with (welcome + owner emails).
  RETURN QUERY SELECT v_tenant_id, v_slug, v_req.email, v_req.tenant_name;
END;
$fn$;

-- PostgreSQL yeni fonksiyona PUBLIC EXECUTE verir → önce geri al, sonra yalnız
-- `app_signup`'a ver (`app_tenant`'a, `cron_purger`'a, `app_admin`'e YOK).
REVOKE EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) TO app_signup;

-- Sahiplik (075/079 deseni): prod'da zaten `migrator`; CI/yerelde ancak `migrator`
-- RLS'i aşabiliyorsa devredilir. `signup_slug_suffix()`'in sahibi 079'da aynı
-- kurala göre belirlendi → ikisi yine aynı sahipte (PUBLIC EXECUTE yok).
DO $$
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    ALTER FUNCTION public.signup_complete(text, timestamptz) OWNER TO migrator;
  END IF;
END
$$;

COMMENT ON FUNCTION public.signup_complete(text, timestamptz) IS
  'ADR-055 K3.3 + ADR-057 K6.3: e-posta doğrulanınca işletmeyi tek transaction''da açar: tenants → tenant_settings → users (admin) → tenant_subscriptions (trial) → legal_acceptances ×2 → signup_fingerprints → audit_logs (tenant.created + subscription.created) → başvuru silinir. Yalnız INSERT (+ davet kullanım işareti). Döner: tenant_id, slug, email, tenant_name (080 — hoş geldin + ürün sahibi e-postaları için). Belirteç yok/süresi geçmiş/yarış → 0 satır. Deneme bitişi now()+14 gün < x ≤ now()+16 gün değilse RAISE. SECURITY DEFINER, search_path sabit (pg_temp en sonda), EXECUTE yalnız app_signup.';

-- === Migration içi doğrulama (079 deseni, bu fonksiyon için) ===
DO $$
DECLARE
  fn       CONSTANT TEXT := 'public.signup_complete(text, timestamptz)';
  fn_oid   OID := 'public.signup_complete(text, timestamptz)'::regprocedure;
  r        TEXT;
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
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
  -- Ek fonksiyonla aynı sahip: değilse sahip ek fonksiyonu çağıramaz (PUBLIC EXECUTE yok).
  IF (SELECT proowner FROM pg_proc WHERE oid = fn_oid)
     <> (SELECT proowner FROM pg_proc WHERE oid = 'public.signup_slug_suffix()'::regprocedure) THEN
    ihlal := ihlal || format('%s ile signup_slug_suffix() sahipleri farklı', fn);
  END IF;
  -- 080'in kendisi: dönüş kolonları birebir.
  IF (SELECT pr.proargnames[3:6] FROM pg_proc pr WHERE pr.oid = fn_oid)
     IS DISTINCT FROM ARRAY['tenant_id', 'slug', 'email', 'tenant_name'] THEN
    ihlal := ihlal || format('%s dönüş kolonları (tenant_id, slug, email, tenant_name) değil', fn);
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-055 (080): signup_complete beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
