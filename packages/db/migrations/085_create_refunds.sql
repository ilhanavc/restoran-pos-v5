-- 085_create_refunds.sql
-- rollback-compat: additive
--
-- ADR-063 K1 (Accepted 2026-12-25), PR-1 — iade defteri. Ödenmiş ve artık geri
-- alınamayan (ADR-033) bir ödemenin tamamının ya da bir kısmının iadesi.
--
-- ADR-049 sınıfı: ADDITIVE (yalnız yeni tablo; mevcut hiçbir kod yolu okumaz ya da
-- yazmaz) → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3). Forward-only (ADR-003
-- §15), idempotent (§16). Geri alma: önce KOD; tablo ve satırlar KALIR. Eski sürüm
-- iadeleri raporda düşmez, rakam geçici olarak brüte döner.
--
-- Tutar ARTI saklanır, eksiye rapor çevirir (ADR-003 C7). `store_date` iadenin
-- YAPILDIĞI iş günüdür ve kayıt anında dondurulur (K6): saat dilimi sonradan
-- değişirse geçmiş günlerin raporu oynamaz.
--
-- 🔑 YETKİ: satır değişmez → app_tenant yalnız SELECT + INSERT; UPDATE ve DELETE
-- ne politika ne yetki olarak var. Yeni tablo varsayılan yetkiyle DOĞAR
-- (000_init.sql:480) → önce REVOKE ALL. `idempotency_key` ops_readonly'ye verilmez.
-- Değiştirme tetikleyicisi (078 deseni) bilerek YOK: kullanıcı silinince
-- `created_by_user_id` boşalır; yapan kişi ayrıca denetim kaydında durur.
--
-- 🔒 KİLİT PROFİLİ: tenants/payments/users üzerinde yalnız FK kurulumunun kısa
-- SHARE ROW EXCLUSIVE kilidi; tablo boş doğar, tarama yok.

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.refunds (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID         NOT NULL REFERENCES public.tenants(id),
  payment_id         UUID         NOT NULL,
  amount_cents       INTEGER      NOT NULL
    CONSTRAINT refunds_amount_cents_check CHECK (amount_cents > 0),
  refund_type        payment_type NOT NULL,
  reason_code        TEXT         NOT NULL
    CONSTRAINT refunds_reason_code_check CHECK (
      reason_code IN ('overcharge', 'duplicate', 'complaint', 'not_delivered', 'other')
    ),
  store_date         DATE         NOT NULL,
  idempotency_key    UUID         NOT NULL,
  created_by_user_id UUID         NULL,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT refunds_tenant_idempotency_key_uq UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT refunds_payment_id_tenant_id_fkey
    FOREIGN KEY (payment_id, tenant_id) REFERENCES public.payments (id, tenant_id),
  CONSTRAINT refunds_created_by_user_id_tenant_id_fkey
    FOREIGN KEY (created_by_user_id, tenant_id) REFERENCES public.users (id, tenant_id)
    ON DELETE SET NULL (created_by_user_id)
);
-- Ödemenin iade toplamı (üst sınır, K3) ve raporun iş günü süzgeci (K8).
CREATE INDEX IF NOT EXISTS refunds_tenant_payment_idx
  ON public.refunds (tenant_id, payment_id);
CREATE INDEX IF NOT EXISTS refunds_tenant_store_date_idx
  ON public.refunds (tenant_id, store_date);

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refunds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS refunds_tenant_select ON public.refunds;
CREATE POLICY refunds_tenant_select ON public.refunds
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS refunds_tenant_insert ON public.refunds;
CREATE POLICY refunds_tenant_insert ON public.refunds
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

REVOKE ALL ON public.refunds FROM app_tenant;
REVOKE ALL ON public.refunds FROM app_admin;
REVOKE ALL ON public.refunds FROM app_signup;
REVOKE ALL ON public.refunds FROM cron_purger;
GRANT SELECT, INSERT ON public.refunds TO app_tenant;
GRANT SELECT (
  id, tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date,
  created_by_user_id, created_at
) ON public.refunds TO ops_readonly;

COMMENT ON TABLE public.refunds IS
  'ADR-063: geri alınamayan ödemelerin iade defteri. Satır eklenir, değiştirilmez ve silinmez. Bir ödemenin iade toplamı ödeme tutarını aşamaz; sınır uygulamada satır kilidi altında denetlenir.';
COMMENT ON COLUMN public.refunds.refund_type IS
  'Paranın geri verildiği yol; ödemenin kendi türünden farklı olabilir. Rapor bu türden düşer.';
COMMENT ON COLUMN public.refunds.store_date IS
  'İadenin yapıldığı iş günü (siparişin günü DEĞİL), kayıt anında işletmenin saat dilimiyle yazılır.';

-- === Migration içi doğrulama (077/083/084 deseni) — etkisiz kalan REVOKE sessizdir ===
DO $$
DECLARE
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'ops_readonly'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    expected := CASE r WHEN 'app_tenant' THEN ARRAY['SELECT', 'INSERT'] ELSE ARRAY[]::TEXT[] END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.refunds', p) <> (p = ANY (expected)) THEN
        ihlal := ihlal || format('%s: %s yetkisi %s', r, p,
          CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      -- ops_readonly'nin kolon düzeyi SELECT'i beklenir; kapsamı aşağıda ayrıca denetlenir.
      CONTINUE WHEN r = 'ops_readonly' AND p = 'SELECT';
      IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, 'public.refunds', p) THEN
        ihlal := ihlal || format('%s: kolon düzeyi %s yetkisi var', r, p);
      END IF;
    END LOOP;
  END LOOP;

  IF has_column_privilege('ops_readonly', 'public.refunds', 'idempotency_key', 'SELECT') THEN
    ihlal := ihlal || 'ops_readonly: idempotency_key okuyabiliyor'::TEXT;
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-063: refunds yetkileri beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
