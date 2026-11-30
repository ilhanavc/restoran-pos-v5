-- 075_create_tenant_subscriptions.sql
-- rollback-compat: additive
--
-- ADR-053 K2 (Accepted 2026-11-28) — abonelik durumu (trial / active / locked /
-- complimentary) için RLS'siz platform tablosu + kilidi koyan TEK yazma yolu
-- `lock_subscription(uuid)` (SECURITY DEFINER). PR-1 (şema + saf alan mantığı).
-- Numara: ADR-053 metni `074` der; ADR-054 K1.6 sıra kilidiyle bekçi `074`'ü
-- aldı, bu dosya `075`'e kaydı. Bekçi (`packages/db/src/catalog-guard.ts`) bu
-- dosyanın tablo ve fonksiyon satırlarını ilk günden denetler.
--
-- ADR-049 sınıfı: ADDITIVE (yeni tablo + yeni fonksiyon; mevcut hiçbir kod yolu
-- okumaz/yazmaz/çağırmaz) → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3).
-- Forward-only (ADR-003 §15), idempotent (ADR-003 §16).
--
-- Geri alma: önce KOD (`pos-release rollback`) — eski sürüm bu tabloyu ve
-- fonksiyonu hiç kullanmaz; ikisi de BIRAKILIR (kullanılmazsa zararsız).
--
-- NEDEN AYRI TABLO, `tenants`'a kolon DEĞİL (ADR-053 K2, bulgu b): `tenants`
-- RLS'siz; durum orada yaşarsa uygulamadaki tek bir yanlış UPDATE başka bir
-- işletmeyi kilitler/açar. Ayrı tablo yetkiyi POZİTİF kurmayı sağlar.
--
-- 🔒 TABLODA PARA / DEKONT / IBAN / AD / E-POSTA YOK — yalnız durum + tarih.
-- Tutar ve dekont referansı denetim izine gider (ADR-053 K7). Bu yüzden tablo
-- RLS'siz okunabilir (ADR-041/042 "pre-context platform tablosu" sınıfı):
-- PR-2'nin önbelleği BÜTÜN tenant'ların durumunu tek sorguyla okur.
--
-- 🔑 YETKİ (ADR-053 K2 + ADR-054 K2.2 "RLS'siz yeni tablo" kuralı):
--   · `app_tenant`  → yalnız SELECT (`REVOKE ALL` + `GRANT SELECT`; varsayılan
--     yetkilerin verdiği INSERT/UPDATE/DELETE açıkça geri alınır).
--   · `cron_purger` → yalnız SELECT (aday listesi). Tabloda DOĞRUDAN UPDATE YOK
--     (security-reviewer BLOCKER B1): tek yazma yolu `lock_subscription()`.
--   · `app_admin`   → yalnız SELECT (aynı kalıpla açıkça yazılır; ortamdan bağımsız).
--   · Diğer bütün yazmalar (oluşturma, uzatma, ödeme, kilit açma,
--     complimentary) yalnız `migrator`'la koşan ops betiği / bootstrap (PR-4).
--
-- 🔑 `lock_subscription()` SAHİBİ: prod'da migration `migrator`'la koşar →
-- sahip kendiliğinden `migrator` (tablo sahibi + BYPASSRLS, süper kullanıcı
-- DEĞİL). CI/yerelde migration `postgres`'le koşar: `migrator` BYPASSRLS ise
-- sahiplik ona devredilir; değilse (CI kabı, 000_init rolü BYPASSRLS'siz açar)
-- sahip `postgres` kalır — BYPASSRLS'siz bir sahip force-RLS'li `orders`'ı
-- SESSİZCE 0 satır sayar ve açık adisyonlu bir tenant'ı kilitlerdi. Bu yüzden
-- (1) aşağıdaki doğrulama sahibin BYPASSRLS/süper kullanıcı olmasını şart koşar,
-- (2) fonksiyon her çağrıda aynı şeyi kendisi de denetler (sonradan
-- `ALTER ROLE … NOBYPASSRLS` sessiz yanlış sayım üretmesin).
--
-- 🔒 KİLİT PROFİLİ: yeni tablo + fonksiyon; mevcut tablolardan yalnız
-- `tenants` okunur (backfill) ve `audit_logs`'a satır eklenir (tenant başına 1;
-- prod'da 2). Sipariş/baskı yolları etkilenmez. `lock_timeout` 064'ten beri
-- kesintisiz konvansiyon; `SET LOCAL` tek tx'te sonraki migration'lara sızar →
-- dosya sonunda `RESET` (068 dersi).

SET LOCAL lock_timeout = '3s';

-- === tenant_subscriptions ===
-- `status` TEXT + CHECK, Postgres ENUM DEĞİL (enum migration tuzağı,
-- [[feedback_enum_migration_incremental_test]]).
CREATE TABLE IF NOT EXISTS public.tenant_subscriptions (
  tenant_id     UUID        PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  status        TEXT        NOT NULL
    CONSTRAINT tenant_subscriptions_status_check
    CHECK (status IN ('trial', 'active', 'locked', 'complimentary')),
  trial_ends_at TIMESTAMPTZ NULL,
  paid_until    TIMESTAMPTZ NULL,
  locked_at     TIMESTAMPTZ NULL,
  lock_reason   TEXT        NULL
    CONSTRAINT tenant_subscriptions_lock_reason_check
    CHECK (lock_reason IN ('trial_expired', 'paid_period_expired')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Tutarlılık (ADR-053 K2): deneme bitiş tarihi olmadan deneme, dönem sonu
  -- olmadan aktif abonelik olamaz.
  CONSTRAINT tenant_subscriptions_trial_has_end
    CHECK (status <> 'trial' OR trial_ends_at IS NOT NULL),
  CONSTRAINT tenant_subscriptions_active_has_paid_until
    CHECK (status <> 'active' OR paid_until IS NOT NULL),
  -- locked ⇔ (locked_at + lock_reason dolu). Kilitli olmayan satırda ikisi de
  -- boş: kilit açılınca temizlenir, geçmişi denetim izi taşır (K7).
  CONSTRAINT tenant_subscriptions_locked_fields
    CHECK (
      (status = 'locked' AND locked_at IS NOT NULL AND lock_reason IS NOT NULL)
      OR (status <> 'locked' AND locked_at IS NULL AND lock_reason IS NULL)
    )
);

DROP TRIGGER IF EXISTS tenant_subscriptions_set_updated_at ON public.tenant_subscriptions;
CREATE TRIGGER tenant_subscriptions_set_updated_at
  BEFORE UPDATE ON public.tenant_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- RLS bilinçli olarak YOK (ADR-053 K2 "RLS duruşu") — güvence yetki düzeyinde.
REVOKE ALL ON public.tenant_subscriptions FROM app_tenant;
GRANT SELECT ON public.tenant_subscriptions TO app_tenant;
REVOKE ALL ON public.tenant_subscriptions FROM cron_purger;
GRANT SELECT ON public.tenant_subscriptions TO cron_purger;
REVOKE ALL ON public.tenant_subscriptions FROM app_admin;
GRANT SELECT ON public.tenant_subscriptions TO app_admin;

COMMENT ON TABLE public.tenant_subscriptions IS
  'ADR-053 K2: tenant başına abonelik durumu (trial/active/locked/complimentary). RLS YOK (platform tablosu, önbellek tüm tenantları tek sorguyla okur); app_tenant/cron_purger/app_admin YALNIZ SELECT. Kilidi yalnız lock_subscription() koyar (cron_purger EXECUTE); diğer her yazma migrator ile ops betiği/bootstrap. Para, dekont, IBAN, kişisel veri YOK — tutar ve dekont denetim izinde (subscription.* olayları).';

COMMENT ON COLUMN public.tenant_subscriptions.status IS
  'trial = 15 günlük deneme (trial_ends_at dolu) · active = ödenmiş dönem (paid_until dolu) · locked = yumuşak kilit, yazma kapalı, okuma açık (locked_at + lock_reason dolu) · complimentary = süresiz ücretsiz iç hesap, süpürme ASLA dokunmaz. Durum saklanır, istek anında tarihten türetilmez (ADR-053 K1.1).';

COMMENT ON COLUMN public.tenant_subscriptions.trial_ends_at IS
  'Deneme bitişi: kayıt günü 1. gün, 15. günün bitişi = tenant saat diliminde 16. günün yerel gece yarısı (ADR-053 K1.3 / S5). Kilit bundan sonraki ilk sessiz saatte (yerel 04:00-06:59) konur.';

COMMENT ON COLUMN public.tenant_subscriptions.paid_until IS
  'Ödenmiş dönemin bitişi: kapsanan son günün bitişi (tenant saat diliminde ertesi günün yerel gece yarısı), trial_ends_at ile aynı kural (ADR-053 K1.3). Ek tolerans yok (K9-AS5).';

COMMENT ON COLUMN public.tenant_subscriptions.locked_at IS
  'Kilidin konduğu an; yalnız status = locked iken dolu (CHECK). Yalnız lock_subscription() yazar.';

COMMENT ON COLUMN public.tenant_subscriptions.lock_reason IS
  'trial_expired | paid_period_expired; yalnız status = locked iken dolu (CHECK).';

-- === lock_subscription(uuid) — cron_purger'ın TEK yazma yolu ===
-- Yalnız trial/active → locked geçişi; ADR-053 K4'ün DB'de ifade edilebilen
-- bütün koşullarını KENDİSİ denetler: süre dolmuş · tenant saat diliminde
-- sessiz saat (yerel 04:00-06:59) · terminal olmayan adisyon yok YA DA üst
-- sınır (süre + 24 saat) geçmiş · complimentary/locked değil. Canlı tenant
-- kemeri (`TENANT_ID`) env'e bağlı olduğu için uygulama tarafındadır (K4.7).
-- Kilit + `subscription.locked` denetim kaydı AYNI transaction'da (ayrışamaz).
-- Satır kilidi (FOR UPDATE) eşzamanlı ops "ödeme alındı" ile yarışı sıraya
-- koyar; koşullu UPDATE ikinci çağrıyı `locked = false` yapar (idempotent).
-- `open_order_count` yalnız sayıldığında doludur (sessiz saatte, vadesi
-- geçmiş trial/active satırda); diğer dallarda NULL. Fonksiyon işletme verisi
-- DÖNDÜRMEZ, yalnız sayı (ADR-053 bulgu c).
-- `search_path` sabit ve `pg_temp` EN SONDA (ADR-054 K2.3 f).
-- Süre + 24 saat: `interval '24 hours'` — `'1 day'` oturum saat dilimine göre
-- DST'de 23/25 saat olurdu; saf fonksiyon (`shared-domain`) ile aynı sabit.
CREATE OR REPLACE FUNCTION public.lock_subscription(p_tenant_id uuid)
RETURNS TABLE (locked boolean, forced boolean, open_order_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_now        timestamptz := now();
  v_status     text;
  v_trial_end  timestamptz;
  v_paid_until timestamptz;
  v_due_at     timestamptz;
  v_reason     text;
  v_tz         text;
  v_local_hour integer;
  v_open       integer;
  v_forced     boolean;
BEGIN
  -- Sahip RLS'i aşamıyorsa `orders` sayımı sessizce 0 döner → açık adisyonlu
  -- tenant kilitlenirdi. Yanlış sayım yerine HATA.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'lock_subscription: fonksiyon sahibi (%) RLS''i aşamıyor (BYPASSRLS yok) — açık adisyon sayımı güvenilmez, kilit konmadı', current_user;
  END IF;

  SELECT s.status, s.trial_ends_at, s.paid_until
    INTO v_status, v_trial_end, v_paid_until
    FROM public.tenant_subscriptions s
   WHERE s.tenant_id = p_tenant_id
   FOR UPDATE;

  IF NOT FOUND OR v_status NOT IN ('trial', 'active') THEN
    RETURN QUERY SELECT false, false, NULL::integer;
    RETURN;
  END IF;

  IF v_status = 'trial' THEN
    v_due_at := v_trial_end;
    v_reason := 'trial_expired';
  ELSE
    v_due_at := v_paid_until;
    v_reason := 'paid_period_expired';
  END IF;

  IF v_due_at IS NULL OR v_due_at > v_now THEN
    RETURN QUERY SELECT false, false, NULL::integer;
    RETURN;
  END IF;

  SELECT ts.timezone INTO v_tz
    FROM public.tenant_settings ts
   WHERE ts.tenant_id = p_tenant_id;
  -- `tenant_settings.timezone` kolon varsayılanı ile aynı.
  v_tz := COALESCE(v_tz, 'Europe/Istanbul');
  v_local_hour := EXTRACT(HOUR FROM (v_now AT TIME ZONE v_tz))::integer;
  IF v_local_hour < 4 OR v_local_hour > 6 THEN
    RETURN QUERY SELECT false, false, NULL::integer;
    RETURN;
  END IF;

  -- Terminal küme `packages/shared-domain/src/subscription.ts` ile aynı.
  -- NOT IN: enum'a eklenen bilinmeyen bir durum "açık" sayılır (kilidi erteler).
  SELECT count(*)::integer INTO v_open
    FROM public.orders o
   WHERE o.tenant_id = p_tenant_id
     AND o.status NOT IN ('paid', 'cancelled', 'void', 'merged');

  IF v_open > 0 AND v_now < v_due_at + interval '24 hours' THEN
    RETURN QUERY SELECT false, false, v_open;
    RETURN;
  END IF;
  v_forced := v_open > 0;

  UPDATE public.tenant_subscriptions s
     SET status = 'locked', locked_at = v_now, lock_reason = v_reason
   WHERE s.tenant_id = p_tenant_id
     AND s.status IN ('trial', 'active')
     AND (CASE WHEN s.status = 'trial' THEN s.trial_ends_at ELSE s.paid_until END) <= v_now;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, v_open;
    RETURN;
  END IF;

  -- Payload anahtarları `shared-domain/audit/allowed-keys.ts`
  -- 'subscription.locked' ile aynı (testle kilitli). Kişisel veri yok.
  INSERT INTO public.audit_logs (
    id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload
  ) VALUES (
    gen_random_uuid(), p_tenant_id, NULL, 'subscription.locked',
    'tenant_subscription', p_tenant_id,
    jsonb_build_object(
      'reason', v_reason,
      'forced', v_forced,
      'open_order_count', v_open,
      'due_at', v_due_at
    )
  );

  RETURN QUERY SELECT true, v_forced, v_open;
END;
$fn$;

-- PostgreSQL yeni fonksiyona PUBLIC EXECUTE verir → önce geri al, sonra yalnız
-- `cron_purger`'a ver (`app_tenant`'a YOK).
REVOKE EXECUTE ON FUNCTION public.lock_subscription(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_subscription(uuid) TO cron_purger;

-- Sahiplik (yukarıdaki 🔑 notu): prod'da zaten `migrator`; CI/yerelde ancak
-- `migrator` RLS'i aşabiliyorsa devredilir.
DO $$
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    ALTER FUNCTION public.lock_subscription(uuid) OWNER TO migrator;
  END IF;
END
$$;

COMMENT ON FUNCTION public.lock_subscription(uuid) IS
  'ADR-053 K2/K4: cron_purger''ın tenant_subscriptions üzerindeki TEK yazma yolu. Yalnız vadesi geçmiş trial/active → locked; sessiz saat (tenant TZ 04:00-06:59) + terminal olmayan adisyon yok ya da süre + 24 saat geçmiş (forced). Kilit + subscription.locked denetim kaydı aynı transaction. complimentary/locked satıra dokunmaz; açamaz, tarih uzatamaz. SECURITY DEFINER, search_path sabit (pg_temp en sonda), EXECUTE yalnız cron_purger.';

-- === Backfill (ADR-053 K2, S4): var olan HER tenant complimentary ===
-- Migration hiçbir tenant'ı kilitleyemez: en kötü sonuç fazladan ücretsiz hesap.
-- Her eklenen satır için `subscription.created` denetim kaydı (026 deseni;
-- `migrator` BYPASSRLS → force-RLS'li `audit_logs`'a takılmaz, ADR-053 bulgu r).
WITH inserted AS (
  INSERT INTO public.tenant_subscriptions (tenant_id, status)
  SELECT t.id, 'complimentary' FROM public.tenants t
  ON CONFLICT (tenant_id) DO NOTHING
  RETURNING tenant_id
)
INSERT INTO public.audit_logs (
  id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload
)
SELECT gen_random_uuid(), i.tenant_id, NULL, 'subscription.created',
       'tenant_subscription', i.tenant_id,
       jsonb_build_object('status', 'complimentary', 'via', 'migration')
  FROM inserted i;

-- === Migration içi doğrulama (074 deseni) ===
-- Grantor uyuşmazlığında REVOKE SESSİZCE hiçbir şey yapmaz (ADR-054 bulgu j);
-- son durum burada ölçülür, sapma varsa RAISE (bekleyen partinin tamamı geri
-- alınır — yarım yetki olmaz).
DO $$
DECLARE
  r      TEXT;
  p      TEXT;
  fn_oid OID := 'public.lock_subscription(uuid)'::regprocedure;
  ihlal  TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin'] LOOP
    IF NOT has_table_privilege(r, 'public.tenant_subscriptions', 'SELECT') THEN
      ihlal := ihlal || format('%s public.tenant_subscriptions üzerinde SELECT yetkisine sahip değil', r);
    END IF;
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.tenant_subscriptions', p) THEN
        ihlal := ihlal || format('%s public.tenant_subscriptions üzerinde %s yetkisine sahip', r, p);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege(r, 'public.tenant_subscriptions', p) THEN
        ihlal := ihlal || format('%s public.tenant_subscriptions üzerinde kolon düzeyi %s yetkisine sahip', r, p);
      END IF;
    END LOOP;
  END LOOP;

  IF has_function_privilege('app_tenant', fn_oid, 'EXECUTE') THEN
    ihlal := ihlal || 'app_tenant lock_subscription(uuid) çağırabiliyor'::TEXT;
  END IF;
  IF has_function_privilege('app_admin', fn_oid, 'EXECUTE') THEN
    ihlal := ihlal || 'app_admin lock_subscription(uuid) çağırabiliyor'::TEXT;
  END IF;
  IF NOT has_function_privilege('cron_purger', fn_oid, 'EXECUTE') THEN
    ihlal := ihlal || 'cron_purger lock_subscription(uuid) çağıramıyor'::TEXT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc pr
     WHERE pr.oid = fn_oid
       AND (pr.proacl IS NULL OR EXISTS (
             SELECT 1 FROM aclexplode(pr.proacl) a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))
  ) THEN
    ihlal := ihlal || 'lock_subscription(uuid) PUBLIC''e EXECUTE açık'::TEXT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr
     WHERE pr.oid = fn_oid
       AND pr.prosecdef
       AND pr.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']
  ) THEN
    ihlal := ihlal || 'lock_subscription(uuid) SECURITY DEFINER değil ya da search_path sabit değil (pg_catalog, public, pg_temp)'::TEXT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.oid = fn_oid
       AND (o.rolbypassrls OR o.rolsuper)
       AND o.rolname NOT IN ('app_tenant', 'cron_purger', 'app_admin')
  ) THEN
    ihlal := ihlal || 'lock_subscription(uuid) sahibi RLS''i aşamıyor ya da uygulama rolü'::TEXT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tenants t
     WHERE NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions s WHERE s.tenant_id = t.id)
  ) THEN
    ihlal := ihlal || 'abonelik satırı olmayan tenant var (backfill eksik)'::TEXT;
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-053: abonelik şeması beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
