-- 078_create_legal_consent_tables.sql
-- rollback-compat: additive
--
-- ADR-057 K1-K3 (Accepted 2026-12-03) — kayıtta sözleşme + aydınlatma metni
-- onayının DEĞİŞTİRİLEMEZ kaydı. PR-1 (yalnız şema). İki RLS'siz platform tablosu:
--   · `legal_document_versions` — metin SÜRÜM KÜTÜĞÜ (K3.3). Satırı migration
--     KOYMAZ; prod'a yalnız ops betiği `legal-publish.ts` (`migrator`) yazar (PR-2).
--   · `legal_acceptances` — ONAY DEFTERİ (K2). Yazma yalnız ADR-055
--     `signup_complete` (SECURITY DEFINER, sahibi `migrator`, mig 079) içinden.
--
-- ADR-049 sınıfı: ADDITIVE (yeni tablolar; mevcut hiçbir kod yolu okumaz/yazmaz,
-- tablolar boş kalır) → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3). Forward-only
-- (ADR-003 §15), idempotent (ADR-003 §16). Geri alma: önce KOD (`pos-release
-- rollback`) — eski sürüm bu tabloları hiç kullanmaz; tablolar BIRAKILIR.
--
-- 🔒 KİŞİSEL VERİ ASGARİ (K2): düz e-posta, düz IP, tarayıcı bilgisi YOK. Kimlik
-- ve adres kanıtı yalnız HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:'|'ip:' || …).
-- `tenant_id`/`user_id` için FK YOK: işletme/kullanıcı silinse de kanıt kalır (K4).
--
-- 🔑 YETKİ (K1.1 + K3.3; 000_init varsayılanları app_tenant'a SIUD, app_admin'e
-- SELECT verdiği için her rolde önce REVOKE ALL):
--   · `legal_acceptances`       → app_admin SELECT; app_tenant / cron_purger /
--                                 app_signup HİÇ.
--   · `legal_document_versions` → app_tenant SELECT (açılış kontrolü, PII yok),
--                                 app_admin SELECT; cron_purger / app_signup HİÇ.
--
-- 🔒 DEĞİŞTİRİLEMEZLİK (K1.2, yetkiye ek ikinci kat): tetikleyiciler rol fark
-- etmeksizin (`migrator` dahil) defterde UPDATE/DELETE/TRUNCATE'i, kütükte
-- DELETE/TRUNCATE'i reddeder; kütükte UPDATE yalnız `superseded_at` NULL→değer.
-- Fonksiyonlar SECURITY INVOKER (000_init `reject_temporal_update` emsali; bekçinin
-- SECURITY DEFINER listesine girmez). Tetikleyiciyi düşürmek migration ister →
-- PR incelemesinde görünür; kabul edilen sınır budur.
--
-- 🔒 KİLİT PROFİLİ: yalnız yeni tablolar; mevcut tabloya FK yok. Sipariş/baskı
-- yolları etkilenmez. `SET LOCAL` tek tx'te sonraki migration'lara sızar →
-- dosya sonunda `RESET` (068 dersi).

SET LOCAL lock_timeout = '3s';

-- === Sürüm kütüğü (K3.3) ===
-- `document_kind` TEXT + CHECK, Postgres ENUM DEĞİL (enum migration tuzağı).
CREATE TABLE IF NOT EXISTS public.legal_document_versions (
  document_kind    TEXT        NOT NULL
    CONSTRAINT legal_document_versions_kind_check
    CHECK (document_kind IN ('terms', 'privacy_notice')),
  document_version TEXT        NOT NULL
    CONSTRAINT legal_document_versions_version_format
    CHECK (document_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\.[0-9]+)?$'),
  content_sha256   TEXT        NOT NULL
    CONSTRAINT legal_document_versions_sha256_format
    CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  published_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  superseded_at    TIMESTAMPTZ NULL,
  -- Emekliye ayrılma yayından önce olamaz (security-review LOW).
  CONSTRAINT legal_document_versions_superseded_after_published
    CHECK (superseded_at IS NULL OR superseded_at >= published_at),
  CONSTRAINT legal_document_versions_pkey
    PRIMARY KEY (document_kind, document_version, content_sha256)
);

-- Her türde en çok bir güncel sürüm (K3.3).
CREATE UNIQUE INDEX IF NOT EXISTS legal_document_versions_current_idx
  ON public.legal_document_versions (document_kind) WHERE superseded_at IS NULL;

-- === Onay defteri (K2) ===
CREATE TABLE IF NOT EXISTS public.legal_acceptances (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- FK YOK (K2/K4): işletme ya da kullanıcı silinse de kanıt kalır.
  tenant_id        UUID        NOT NULL,
  user_id          UUID        NOT NULL,
  email_hmac       TEXT        NOT NULL
    CONSTRAINT legal_acceptances_email_hmac_format
    CHECK (email_hmac ~ '^[0-9a-f]{64}$'),
  document_kind    TEXT        NOT NULL
    CONSTRAINT legal_acceptances_kind_check
    CHECK (document_kind IN ('terms', 'privacy_notice')),
  document_version TEXT        NOT NULL,
  content_sha256   TEXT        NOT NULL,
  accepted_at      TIMESTAMPTZ NOT NULL,
  ip_hmac          TEXT        NOT NULL
    CONSTRAINT legal_acceptances_ip_hmac_format
    CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  -- `ops` YOK: işletmeci müşteri adına onay veremez (K2 bulgu i).
  via              TEXT        NOT NULL
    CONSTRAINT legal_acceptances_via_check
    CHECK (via IN ('signup', 'reconsent')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- "Tam olarak hangi metin": kütükte olmayan (taslak / uydurma) sürüm yazılamaz.
  CONSTRAINT legal_acceptances_document_fkey
    FOREIGN KEY (document_kind, document_version, content_sha256)
    REFERENCES public.legal_document_versions (document_kind, document_version, content_sha256)
);

-- "Bu işletmenin onayları" ops sorgusu.
CREATE INDEX IF NOT EXISTS legal_acceptances_tenant_idx
  ON public.legal_acceptances (tenant_id);

-- === Değiştirilemezlik tetikleyicileri (K1.2) ===
-- search_path sabit (security-review LOW; ADR-054 SF-i / lock_subscription dersiyle
-- tutarlı): `=` ve diğer operatörler pg_catalog'dan çözülür, oturumun yolundan değil.
CREATE OR REPLACE FUNCTION public.legal_acceptances_reject_change() RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'legal_acceptances değiştirilemez (ADR-057 K1.2): % reddedildi', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.legal_document_versions_guard_change() RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Tek izinli geçiş: güncel sürümün emekliye ayrılması (superseded_at NULL→değer),
  -- başka hiçbir kolon değişmeden.
  IF TG_OP = 'UPDATE'
     AND OLD.superseded_at IS NULL
     AND NEW.superseded_at IS NOT NULL
     AND NEW.document_kind = OLD.document_kind
     AND NEW.document_version = OLD.document_version
     AND NEW.content_sha256 = OLD.content_sha256
     AND NEW.published_at = OLD.published_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'legal_document_versions değiştirilemez (ADR-057 K3.3): % reddedildi — yalnız superseded_at NULL→değer geçişine izin var', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE TRIGGER legal_acceptances_immutable
  BEFORE UPDATE OR DELETE ON public.legal_acceptances
  FOR EACH ROW EXECUTE FUNCTION public.legal_acceptances_reject_change();

CREATE OR REPLACE TRIGGER legal_acceptances_no_truncate
  BEFORE TRUNCATE ON public.legal_acceptances
  FOR EACH STATEMENT EXECUTE FUNCTION public.legal_acceptances_reject_change();

CREATE OR REPLACE TRIGGER legal_document_versions_immutable
  BEFORE UPDATE OR DELETE ON public.legal_document_versions
  FOR EACH ROW EXECUTE FUNCTION public.legal_document_versions_guard_change();

CREATE OR REPLACE TRIGGER legal_document_versions_no_truncate
  BEFORE TRUNCATE ON public.legal_document_versions
  FOR EACH STATEMENT EXECUTE FUNCTION public.legal_document_versions_guard_change();

-- === Yetkiler — RLS bilinçli olarak YOK (K1 B), güvence yetki düzeyinde ===
REVOKE ALL ON public.legal_acceptances FROM app_tenant;
REVOKE ALL ON public.legal_acceptances FROM cron_purger;
REVOKE ALL ON public.legal_acceptances FROM app_admin;
GRANT SELECT ON public.legal_acceptances TO app_admin;

REVOKE ALL ON public.legal_document_versions FROM app_tenant;
GRANT SELECT ON public.legal_document_versions TO app_tenant;
REVOKE ALL ON public.legal_document_versions FROM cron_purger;
REVOKE ALL ON public.legal_document_versions FROM app_admin;
GRANT SELECT ON public.legal_document_versions TO app_admin;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_signup') THEN
    REVOKE ALL ON public.legal_acceptances FROM app_signup;
    REVOKE ALL ON public.legal_document_versions FROM app_signup;
  END IF;
END
$$;

COMMENT ON TABLE public.legal_document_versions IS
  'ADR-057 K3.3: hukuki metin sürüm kütüğü (tür + sürüm + SHA-256). Satırı yalnız ops betiği legal-publish.ts (migrator) yazar; migration koymaz. Tetikleyici: DELETE/TRUNCATE yok, UPDATE yalnız superseded_at NULL→değer. RLS YOK: app_tenant SELECT, app_admin SELECT, cron_purger/app_signup hiç.';

COMMENT ON TABLE public.legal_acceptances IS
  'ADR-057 K1-K2: sözleşme + aydınlatma onay defteri, DEĞİŞTİRİLEMEZ (tetikleyici: UPDATE/DELETE/TRUNCATE herkese kapalı, migrator dahil). Yazma yalnız signup_complete (ADR-055) içinden. Düz e-posta/IP/tarayıcı bilgisi YOK. RLS YOK: app_admin SELECT, diğer roller hiç.';

COMMENT ON COLUMN public.legal_acceptances.email_hmac IS
  'HMAC-SHA256(SIGNUP_HMAC_PEPPER, ''email:'' || kanonik adres), hex — ADR-056 recipient_hmac ile aynı tanım.';

COMMENT ON COLUMN public.legal_acceptances.ip_hmac IS
  'HMAC-SHA256(SIGNUP_HMAC_PEPPER, ''ip:'' || IP), hex — düz IP tutulmaz (ADR-057 K2.1).';

COMMENT ON COLUMN public.legal_acceptances.accepted_at IS
  'Kutunun işaretlendiği an = başvuru anı (signup_requests.created_at), doğrulama anı değil. created_at = satırın yazıldığı an.';

-- === Migration içi doğrulama (075/077 deseni) ===
-- Grantor uyuşmazlığında REVOKE SESSİZCE hiçbir şey yapmaz (ADR-054 bulgu j);
-- son durum burada ölçülür, sapma varsa RAISE (partinin tamamı geri alınır).
DO $$
DECLARE
  t        TEXT;
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH t IN ARRAY ARRAY['public.legal_acceptances', 'public.legal_document_versions'] LOOP
    FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      expected := CASE
        WHEN r = 'app_admin' THEN ARRAY['SELECT']
        WHEN r = 'app_tenant' AND t = 'public.legal_document_versions' THEN ARRAY['SELECT']
        ELSE ARRAY[]::TEXT[]
      END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) <> (p = ANY (expected)) THEN
          ihlal := ihlal || format('%s %s üzerinde %s yetkisi %s', r, t, p,
            CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde kolon düzeyi %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t::regclass AND c.relrowsecurity) THEN
      ihlal := ihlal || format('%s RLS açık (ADR-057 K1 RLS''siz platform tablosu der)', t);
    END IF;
  END LOOP;

  -- Değiştirilemezlik tetikleyicileri var ve ETKİN (tgenabled = 'O'); DISABLE
  -- edilmiş ya da düşürülmüş bir tetikleyici ikinci katı sessizce kaldırırdı.
  FOREACH t IN ARRAY ARRAY[
    'public.legal_acceptances:legal_acceptances_immutable',
    'public.legal_acceptances:legal_acceptances_no_truncate',
    'public.legal_document_versions:legal_document_versions_immutable',
    'public.legal_document_versions:legal_document_versions_no_truncate'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger tg
       WHERE tg.tgrelid = split_part(t, ':', 1)::regclass
         AND tg.tgname = split_part(t, ':', 2)
         AND NOT tg.tgisinternal
         AND tg.tgenabled = 'O'
    ) THEN
      ihlal := ihlal || format('%s tetikleyicisi %s yok ya da etkin değil',
        split_part(t, ':', 1), split_part(t, ':', 2));
    END IF;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-057: onay kaydı şeması beklenen durumda değil — REVOKE etkisiz kalmış ya da tetikleyici kapatılmış olabilir: %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
