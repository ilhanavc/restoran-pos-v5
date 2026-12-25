-- 086_add_order_discount.sql
-- rollback-compat: additive
--
-- ADR-064 K1 (Accepted 2026-12-25), PR-1 — hesap indirimi. Hesap başına tek
-- indirim: girilen kural (`discount_type` + `discount_value`) ve kuralın o anki
-- sonucu (`discount_cents`). `total_cents` indirim SONRASI ödenecek tutar olarak
-- kalır; ara toplam = total_cents + discount_cents (K3).
--
-- ADR-049 sınıfı: ADDITIVE (NULL kabul eden ya da sabit varsayılanlı yeni kolonlar;
-- bu sürümde hiçbir kod yolu okumaz ya da yazmaz) → ayrı geri-alma dosyası YAZILMAZ
-- (ADR-049 K3). Forward-only (ADR-003 §15), idempotent (§16).
--
-- `discount_by_user_id` "ya hepsi boş ya hepsi dolu" kuralına GİRMEZ: kullanıcı
-- silinince boşalır, kural kullanıcı silmeyi kilitlerdi (044 dersi). Yapanın adı
-- `discount_by_name`'de kalır (019 deseni); personel adıdır → ops_readonly GÖRMEZ.
--
-- 🔒 KİLİT PROFİLİ: `orders` üzerinde kısa ACCESS EXCLUSIVE. Sabit varsayılan tabloyu
-- yeniden yazmaz; CHECK ve FK mevcut satırları bir kez tarar (canlıda birkaç bin
-- satır, milisaniyeler). users üzerinde FK'nin kısa SHARE ROW EXCLUSIVE kilidi.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS discount_type       TEXT        NULL,
  ADD COLUMN IF NOT EXISTS discount_value      INTEGER     NULL,
  ADD COLUMN IF NOT EXISTS discount_cents      INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_by_user_id UUID        NULL,
  ADD COLUMN IF NOT EXISTS discount_by_name    TEXT        NULL,
  ADD COLUMN IF NOT EXISTS discounted_at       TIMESTAMPTZ NULL;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_discount_rule_check,
  DROP CONSTRAINT IF EXISTS orders_discount_cents_check,
  DROP CONSTRAINT IF EXISTS orders_discount_all_or_none,
  DROP CONSTRAINT IF EXISTS orders_discount_by_user_fk;
ALTER TABLE public.orders
  -- percent: 1..100 · amount: kuruş, en az 1
  ADD CONSTRAINT orders_discount_rule_check CHECK (
    discount_type IS NULL
    OR (discount_type = 'percent' AND discount_value BETWEEN 1 AND 100)
    OR (discount_type = 'amount' AND discount_value >= 1)
  ),
  -- Kural yoksa indirim de yok; TL indirim girilen tutarı aşamaz. Kural varken 0
  -- olabilir (bütün ürünler iptal).
  ADD CONSTRAINT orders_discount_cents_check CHECK (
    discount_cents >= 0
    AND (discount_type IS NOT NULL OR discount_cents = 0)
    AND (discount_type IS DISTINCT FROM 'amount' OR discount_cents <= discount_value)
  ),
  -- Yapanın kimliği yalnız indirim varken dolu olabilir; boşalması serbesttir.
  ADD CONSTRAINT orders_discount_all_or_none CHECK (
    num_nonnulls(discount_type, discount_value, discount_by_name, discounted_at) IN (0, 4)
    AND (discount_type IS NOT NULL OR discount_by_user_id IS NULL)
  ),
  ADD CONSTRAINT orders_discount_by_user_fk
    FOREIGN KEY (discount_by_user_id, tenant_id) REFERENCES public.users (id, tenant_id)
    ON DELETE SET NULL (discount_by_user_id);

-- Yeni kolonlar `orders`'ın mevcut RLS politikasına ve app_tenant tablo yetkisine
-- girer. Salt-okur teşhis rolü kolon kolon yetkilidir (082); ad hariç.
GRANT SELECT (
  discount_type, discount_value, discount_cents, discount_by_user_id, discounted_at
) ON public.orders TO ops_readonly;

COMMENT ON COLUMN public.orders.discount_type IS
  'ADR-064: girilen indirim kuralı: percent | amount. NULL = indirim yok.';
COMMENT ON COLUMN public.orders.discount_value IS
  'ADR-064: percent ise 1..100, amount ise kuruş. Girildiği gibi durur; sonucu discount_cents.';
COMMENT ON COLUMN public.orders.discount_cents IS
  'ADR-064 K3: kuralın o anki sonucu (kuruş). Ara toplam = total_cents + discount_cents; ikisi her zaman aynı UPDATE ile yazılır.';
COMMENT ON COLUMN public.orders.discount_by_name IS
  'ADR-064: indirimi yapanın o anki adı; kullanıcı silinse de kalır.';

DO $$
BEGIN
  IF has_column_privilege('ops_readonly', 'public.orders', 'discount_by_name', 'SELECT') THEN
    RAISE EXCEPTION 'ADR-064: ops_readonly indirimi yapanın adını okuyabiliyor';
  END IF;
END
$$;

RESET lock_timeout;
