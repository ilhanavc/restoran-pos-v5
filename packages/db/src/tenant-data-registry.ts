/**
 * ADR-066 K7 — what happens to every tenant-bound table when a tenant is
 * exported (K3) and purged (K5). One row per table; the integration test
 * compares it with the migrated database, so a new table or column cannot be
 * forgotten.
 *
 * - An exported column names the Turkish heading it is written under; a column
 *   that is not in the file says why.
 * - `keepWhen` is the SQL condition a row must satisfy to survive the purge (K6).
 *   A `delete` table without it must end up empty.
 * - What K3 did not decide was closed by ADR-066 Amendment 1.
 */

export type ExportSheet =
  | 'Özet'
  | 'Siparişler'
  | 'Sipariş ürünleri'
  | 'Platform siparişleri'
  | 'Ödemeler'
  | 'İadeler'
  | 'Müşteriler'
  | 'Telefonlar'
  | 'Adresler'
  | 'Kategoriler'
  | 'Ürünler ve porsiyonlar'
  | 'Özellikler'
  | 'Bölgeler ve masalar'
  | 'Personel'
  | 'Ayarlar';

type Skipped = { skip: string; sheet?: never; columns?: never; heading?: never; writes?: never };

export type ExportColumn =
  | {
      /** The same heading twice on one sheet is one column. */
      heading: string;
      /** What the file shows when it is not the stored value; an id is never written. */
      writes?: string;
      /** K3.4: written empty when the order's customer was deleted ("Anonim"). */
      blankIfCustomerDeleted?: true;
      skip?: never;
    }
  | Skipped;

type ExportRule =
  | { sheet: ExportSheet; columns: Readonly<Record<string, ExportColumn>>; skip?: never }
  | Skipped;

type PurgeRule =
  | { purge: 'delete'; keepWhen?: never; reason?: never }
  | { purge: 'delete' | 'keep'; keepWhen: string; reason: string };

export type TenantTableRule = PurgeRule & { export: ExportRule };

const SECRET = { skip: 'sır: şifre, oturum, cihaz, kod ya da anahtar kaydı (K3.3)' };
const TECHNICAL_COPY = { skip: '30 günde silinen teknik kopya (K3.3)' };
const PLATFORM_RECORD = { skip: 'platformun kaydı (K3.3)' };

const ID = { skip: 'teknik kimlik' };
const TENANT = { skip: 'işletme kimliği; dosya zaten tek işletmenin' };
const ROW_TIME = { skip: 'satırın teknik zaman damgası' };
const RETRY_KEY = { skip: 'tekrar gönderim anahtarı (teknik)' };
const SORT = { skip: 'ekran sırası; satırlar bu sırayla yazılır' };
const DISPLAY = { skip: 'ekran görünümü ayarı' };
const PRINTING = { skip: 'yazıcı yönlendirme ayarı; K3.2 ayarlardan yalnız fiş metni ve saat dilimini sayar' };
const FROM_ORDERS = { skip: 'aynı dosyadaki siparişlerden hesaplanır' };
const NOT_IN_SETTINGS = { skip: 'K3.2 ayarlardan yalnız fiş metinleri ve saat dilimini sayar' };

const STAFF_ID = { skip: 'bağ kimliği; yerine yanındaki ad kolonu, o boşsa kullanıcı adı yazılır' };

// A deleted user leaves the id empty, so the cell is empty too.
const STAFF_NAME = 'users.username';
// Order numbers restart every day: the order's store_date is written beside it.
const ORDER_NO = { heading: 'Sipariş no', writes: 'orders.order_no' };
const CUSTOMER = { heading: 'Müşteri', writes: 'customers.full_name' };
const PRODUCT = { heading: 'Ürün', writes: 'products.name' };
const CATEGORY = { heading: 'Kategori', writes: 'categories.name' };
const ATTRIBUTE_GROUP = { heading: 'Özellik', writes: 'attribute_groups.name' };
// Deleted catalogue records are in the file, because old orders point to them.
const DELETED = { heading: 'Silinmiş', writes: 'Evet / Hayır' };

/**
 * ADR-066 K5, Amendment 1 — audit events whose rows survive the purge. No payload
 * here may hold personal data of the tenant's staff or customers. The `tenant.*`
 * events are written by later PRs of ADR-066.
 */
export const AUDIT_EVENTS_KEPT = [
  'subscription.created',
  'subscription.trial_extended',
  'subscription.payment_recorded',
  'subscription.locked',
  'subscription.unlocked',
  'subscription.complimentary_set',
  'tenant.export_requested',
  'tenant.export_downloaded',
  'tenant.closure_confirmed',
  'tenant.closure_cancelled',
  'tenant.closure_held',
  'tenant.closure_notice_recorded',
  'tenant.closed',
  'tenant.purged',
] as const;

/** `subscription.*` and `tenant.*` events that are deleted with the tenant, and why. */
export const AUDIT_EVENTS_NOT_KEPT: Readonly<Record<string, string>> = {
  'tenant.created': 'ödeme, indirme ya da silme kanıtı değil; açılış tarihi tenant_closures kaydında durur (K5)',
};

export const TENANT_DATA_REGISTRY = {
  // Not a `tenant_id` table, but its row survives the purge under a condition (K6).
  tenants: {
    purge: 'keep',
    keepWhen:
      "name = 'Silinmiş işletme' AND slug = 'silinmis-' || right(id::text, 12) AND deleted_at IS NOT NULL",
    reason: 'satır giderse abonelik satırı da gider, kapı açılır; kayıtlar sahipsiz kalır (K5)',
    export: {
      sheet: 'Özet',
      columns: {
        id: ID,
        name: { heading: 'İşletme' },
        slug: { heading: 'İşletme kodu' },
        deleted_at: { skip: 'platformun kapanış damgası; dolu ise indirme de yoktur' },
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },

  tenant_exports: { purge: 'delete', export: { skip: 'teknik: indirme isteklerinin kaydı, içerik taşımaz' } },
  trusted_devices: { purge: 'delete', export: SECRET },
  login_challenges: { purge: 'delete', export: SECRET },
  account_link_tokens: { purge: 'delete', export: SECRET },
  refresh_tokens: { purge: 'delete', export: SECRET },

  print_jobs: { purge: 'delete', export: TECHNICAL_COPY },
  call_logs: { purge: 'delete', export: TECHNICAL_COPY },
  caller_bridge_keys: { purge: 'delete', export: SECRET },
  agents: { purge: 'delete', export: SECRET },
  agent_registration_keys: { purge: 'delete', export: SECRET },

  orders: {
    purge: 'delete',
    export: {
      sheet: 'Siparişler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        table_id: { skip: 'bağ kimliği; yerine masa ve bölge adı yazılır' },
        customer_id: { ...CUSTOMER, blankIfCustomerDeleted: true },
        order_type: { heading: 'Sipariş türü' },
        status: { heading: 'Durum' },
        order_no: { heading: 'Sipariş no' },
        store_date: { heading: 'Tarih' },
        is_fully_comped: { heading: 'Tamamı ikram' },
        total_cents: { heading: 'Toplam (TL)' },
        note: { heading: 'Sipariş notu', blankIfCustomerDeleted: true },
        created_at: { heading: 'Açılış zamanı' },
        updated_at: ROW_TIME,
        waiter_user_id: { heading: 'Garson', writes: STAFF_NAME },
        takeaway_stage: { heading: 'Paket aşaması' },
        planned_payment_type: { heading: 'Planlanan ödeme türü' },
        delivery_address_snapshot: { heading: 'Teslimat adresi', blankIfCustomerDeleted: true },
        delivery_note: { heading: 'Adres tarifi', blankIfCustomerDeleted: true },
        table_code_snapshot: { heading: 'Masa' },
        area_name_snapshot: { heading: 'Bölge' },
        merged_into_order_id: { heading: 'Birleştiği sipariş no', writes: 'orders.order_no' },
        idempotency_key: RETRY_KEY,
        discount_type: { heading: 'İndirim türü' },
        // Percent (1–100) or kuruş, depending on discount_type.
        discount_value: { heading: 'İndirim değeri' },
        discount_cents: { heading: 'İndirim (TL)' },
        discount_by_user_id: STAFF_ID,
        discount_by_name: { heading: 'İndirim yapan' },
        discounted_at: { heading: 'İndirim zamanı' },
        channel: { heading: 'Platform' },
        platform_order_id: { heading: 'Platform sipariş kodu', writes: 'platform_orders.external_code' },
      },
    },
  },
  order_items: {
    purge: 'delete',
    export: {
      sheet: 'Sipariş ürünleri',
      columns: {
        id: ID,
        tenant_id: TENANT,
        order_id: ORDER_NO,
        product_id: { skip: 'bağ kimliği; yerine siparişteki ürün adı yazılır' },
        product_name: { heading: 'Ürün' },
        category_name_snapshot: { heading: 'Kategori' },
        unit_price_cents: { heading: 'Birim fiyat (TL)' },
        quantity: { heading: 'Adet' },
        total_cents: { heading: 'Tutar (TL)' },
        is_comped: { heading: 'İkram' },
        note: { heading: 'Ürün notu', blankIfCustomerDeleted: true },
        created_at: { heading: 'Eklenme zamanı' },
        created_by_user_id: STAFF_ID,
        created_by_name: { heading: 'Kaydeden' },
        status: { heading: 'Durum' },
        variant_id_snapshot: { skip: 'bağ kimliği; yerine porsiyon adı yazılır' },
        variant_name_snapshot: { heading: 'Porsiyon' },
        variant_price_delta_cents_snapshot: { heading: 'Porsiyon farkı (TL)' },
        updated_at: ROW_TIME,
        kitchen_override: PRINTING,
      },
    },
  },
  order_item_attributes: {
    purge: 'delete',
    export: {
      sheet: 'Sipariş ürünleri',
      columns: {
        id: ID,
        tenant_id: TENANT,
        order_item_id: { skip: 'bağ kimliği; seçenek kendi ürününün altındaki satıra yazılır' },
        attribute_group_id: { skip: 'bağ kimliği; yerine özellik adı yazılır' },
        attribute_option_id: { skip: 'bağ kimliği; yerine seçenek adı yazılır' },
        group_name_snapshot: { heading: 'Özellik' },
        option_name_snapshot: { heading: 'Seçenek' },
        extra_price_cents_snapshot: { heading: 'Ek ücret (TL)' },
        created_at: ROW_TIME,
      },
    },
  },
  order_item_batches: {
    purge: 'delete',
    export: { skip: 'teknik: tekrar gönderim koruması, restoran verisi taşımaz' },
  },
  order_no_counters: {
    purge: 'delete',
    export: { skip: 'teknik: günlük sipariş no sayacı; sipariş no zaten dosyada' },
  },

  platform_outbox: { purge: 'delete', export: { skip: 'teknik: platforma gidecek bildirim kuyruğu' } },
  // Rejected and expired ones too: the file is the only place that still shows them (ADR-067 K1).
  platform_orders: {
    purge: 'delete',
    export: {
      sheet: 'Platform siparişleri',
      columns: {
        id: ID,
        tenant_id: TENANT,
        connection_id: { heading: 'Platform', writes: 'platform_connections.platform' },
        external_id: { skip: 'platformun teknik sipariş kimliği; yerine görünen kod yazılır' },
        external_code: { heading: 'Platform sipariş kodu' },
        status: { heading: 'Durum' },
        is_test: { heading: 'Deneme siparişi' },
        delivery_mode: { heading: 'Teslim eden' },
        placed_at: { heading: 'Sipariş zamanı' },
        expires_at: { skip: 'cevap süresi; sipariş sonuçlanınca anlamı kalmaz' },
        requested_for: { heading: 'İstenen teslim zamanı' },
        sale_total_cents: { heading: 'Satış tutarı (TL)' },
        vendor_discount_cents: { heading: 'Restoran indirimi (TL)' },
        platform_discount_cents: { heading: 'Platform indirimi (TL)' },
        collect_cents: { heading: 'Teslimde alınacak (TL)' },
        collect_extra_cents: { heading: 'Bunun bahşişi (TL)' },
        platform_due_cents: { heading: 'Platform alacağı (TL)' },
        collect_type: { heading: 'Teslimde ödeme türü' },
        payment_label: { skip: 'platformun ödeme kodu; türü yanındaki kolonda' },
        flags: { skip: 'teknik: tutar ve ödeme uyarı işaretleri' },
        items: { skip: 'kabul edilen siparişin ürünleri "Sipariş ürünleri" sayfasında' },
        customer_name: { heading: 'Müşteri' },
        customer_phone: { heading: 'Telefon' },
        delivery_address: { heading: 'Teslimat adresi' },
        delivery_directions: { heading: 'Adres tarifi' },
        customer_note: { heading: 'Müşteri notu' },
        contact_purged_at: { heading: 'Müşteri bilgisinin silindiği zaman' },
        callback_urls: { skip: 'teknik: platforma cevap adresleri' },
        prep_minutes: { heading: 'Hazırlama süresi (dk)' },
        decided_at: { heading: 'Karar zamanı' },
        decided_by_user_id: { heading: 'Karar veren', writes: STAFF_NAME },
        decided_source: { heading: 'Kararın kaynağı' },
        reason_code: { skip: 'ret ya da iptalin teknik kodu' },
        cancel_requested_at: { heading: 'İptal zamanı' },
        cancelled_items: { skip: 'platformda iptal edilen ürünün uyarısı; adisyonu değiştirmez' },
        acknowledged_version: { skip: 'teknik: "Gördüm" işareti' },
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },
  platform_product_links: { purge: 'delete', export: { skip: 'platform ürün eşlemesi (ayar)' } },
  platform_closed_products: { purge: 'delete', export: { skip: 'platformda satışa kapatılmış ürün (ayar)' } },
  platform_connections: { purge: 'delete', export: SECRET },

  payments: {
    purge: 'delete',
    export: {
      sheet: 'Ödemeler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        order_id: ORDER_NO,
        payment_type: { heading: 'Ödeme türü' },
        payment_scope: { heading: 'Ödeme kapsamı' },
        amount_cents: { heading: 'Tutar (TL)' },
        created_at: { heading: 'Ödeme zamanı' },
        created_by_user_id: { heading: 'Kaydeden', writes: STAFF_NAME },
        idempotency_key: RETRY_KEY,
        payer_no: { heading: 'Ödeyen no' },
        payer_label: { heading: 'Ödeyen', blankIfCustomerDeleted: true },
        cash_received_cents: { heading: 'Alınan nakit (TL)' },
        change_amount_cents: { heading: 'Para üstü (TL)' },
        note: { heading: 'Ödeme notu', blankIfCustomerDeleted: true },
        tip_amount_cents: { heading: 'Bahşiş (TL)' },
        // Without these two a voided payment would read as money received.
        voided_at: { heading: 'İptal zamanı' },
        voided_by_user_id: { heading: 'İptal eden', writes: STAFF_NAME },
        void_reason_code: { heading: 'İptal sebebi' },
      },
    },
  },
  payment_items: {
    purge: 'delete',
    export: {
      sheet: 'Ödemeler',
      columns: {
        payment_id: { skip: 'bağ kimliği; kendi ödemesinin altındaki satıra yazılır' },
        order_item_id: { heading: 'Ödenen ürün', writes: 'order_items.product_name' },
        tenant_id: TENANT,
        quantity: { heading: 'Ödenen adet' },
        unit_price_cents_snapshot: { heading: 'Ödenen birim fiyat (TL)' },
        line_total_cents: { heading: 'Ödenen ürün tutarı (TL)' },
        payer_no: { heading: 'Ürünü ödeyen no' },
        payer_label: { heading: 'Ürünü ödeyen', blankIfCustomerDeleted: true },
      },
    },
  },
  refunds: {
    purge: 'delete',
    export: {
      sheet: 'İadeler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        payment_id: ORDER_NO,
        amount_cents: { heading: 'İade tutarı (TL)' },
        refund_type: { heading: 'İade yolu' },
        reason_code: { heading: 'İade sebebi' },
        store_date: { heading: 'İade günü' },
        idempotency_key: RETRY_KEY,
        created_by_user_id: { heading: 'Kaydeden', writes: STAFF_NAME },
        created_at: { heading: 'İade zamanı' },
      },
    },
  },

  customers: {
    purge: 'delete',
    export: {
      sheet: 'Müşteriler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        full_name: { heading: 'Müşteri' },
        note: { heading: 'Müşteri notu' },
        deleted_at: {
          skip: 'silinmiş müşterinin satırı dosyaya hiç girmez: kişisel verisi silinmiş, kaydı anonimleştirilmiştir',
        },
        created_at: { heading: 'Kayıt tarihi' },
        updated_at: ROW_TIME,
        is_blacklisted: { heading: 'Kara listede' },
        blacklist_reason: { heading: 'Kara liste sebebi' },
        total_orders: FROM_ORDERS,
        last_order_at: FROM_ORDERS,
        legacy_v3_no: { skip: 'eski programdan aktarımın teknik izi' },
      },
    },
  },
  customer_phones: {
    purge: 'delete',
    export: {
      sheet: 'Telefonlar',
      columns: {
        id: ID,
        tenant_id: TENANT,
        customer_id: CUSTOMER,
        normalized_phone: { skip: 'aynı numaranın arama için sadeleştirilmiş biçimi' },
        created_at: ROW_TIME,
        raw_phone: { heading: 'Telefon' },
        is_primary: { heading: 'Asıl numara' },
        is_mobile: { heading: 'Cep telefonu' },
      },
    },
  },
  customer_addresses: {
    purge: 'delete',
    export: {
      sheet: 'Adresler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        customer_id: CUSTOMER,
        title: { heading: 'Adres başlığı' },
        address_line: { heading: 'Adres' },
        district: { heading: 'İlçe' },
        neighborhood: { heading: 'Mahalle' },
        address_note: { heading: 'Adres notu' },
        is_default: { heading: 'Varsayılan adres' },
        is_deleted: { skip: 'silinmiş adresin satırı dosyaya hiç girmez: kişi ya da restoran onu sildirmiştir' },
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },

  categories: {
    purge: 'delete',
    export: {
      sheet: 'Kategoriler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        name: { heading: 'Kategori' },
        sort_order: SORT,
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
        icon: DISPLAY,
        color: DISPLAY,
        kitchen_print: PRINTING,
        print_station: PRINTING,
      },
    },
  },
  products: {
    purge: 'delete',
    export: {
      sheet: 'Ürünler ve porsiyonlar',
      columns: {
        id: ID,
        tenant_id: TENANT,
        category_id: CATEGORY,
        name: { heading: 'Ürün' },
        price_cents: { heading: 'Fiyat (TL)' },
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
        description: { heading: 'Açıklama' },
        barcode: { heading: 'Barkod' },
        is_active: { heading: 'Menüde aktif' },
        sort_order: SORT,
      },
    },
  },
  product_variants: {
    purge: 'delete',
    export: {
      sheet: 'Ürünler ve porsiyonlar',
      columns: {
        id: ID,
        tenant_id: TENANT,
        product_id: PRODUCT,
        name: { heading: 'Porsiyon' },
        price_delta_cents: { heading: 'Porsiyon farkı (TL)' },
        is_default: { heading: 'Varsayılan porsiyon' },
        sort_order: SORT,
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },
  attribute_groups: {
    purge: 'delete',
    export: {
      sheet: 'Özellikler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        name: { heading: 'Özellik' },
        selection_type: { heading: 'Seçim tipi' },
        is_required: { heading: 'Seçim zorunlu' },
        sort_order: SORT,
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },
  attribute_options: {
    purge: 'delete',
    export: {
      sheet: 'Özellikler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        group_id: ATTRIBUTE_GROUP,
        name: { heading: 'Seçenek' },
        extra_price_cents: { heading: 'Ek ücret (TL)' },
        is_default: { heading: 'Varsayılan seçenek' },
        sort_order: SORT,
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },
  product_attribute_groups: {
    purge: 'delete',
    export: {
      sheet: 'Özellikler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        product_id: PRODUCT,
        group_id: ATTRIBUTE_GROUP,
        sort_order: SORT,
        created_at: ROW_TIME,
      },
    },
  },
  category_attribute_groups: {
    purge: 'delete',
    export: {
      sheet: 'Özellikler',
      columns: {
        id: ID,
        tenant_id: TENANT,
        category_id: CATEGORY,
        group_id: ATTRIBUTE_GROUP,
        sort_order: SORT,
        created_at: ROW_TIME,
      },
    },
  },

  areas: {
    purge: 'delete',
    export: {
      sheet: 'Bölgeler ve masalar',
      columns: {
        id: ID,
        tenant_id: TENANT,
        name: { heading: 'Bölge' },
        sort_order: SORT,
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
      },
    },
  },
  tables: {
    purge: 'delete',
    export: {
      sheet: 'Bölgeler ve masalar',
      columns: {
        id: ID,
        tenant_id: TENANT,
        code: { heading: 'Masa' },
        capacity: { heading: 'Kişi sayısı' },
        deleted_at: DELETED,
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
        area_id: { heading: 'Bölge', writes: 'areas.name' },
        display_no: { heading: 'Masa no' },
      },
    },
  },

  users: {
    purge: 'delete',
    export: {
      sheet: 'Personel',
      columns: {
        id: ID,
        tenant_id: TENANT,
        role: { heading: 'Rol' },
        username: { heading: 'Kullanıcı adı' },
        password_hash: { skip: 'sır: şifre özeti (K3.3)' },
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
        email: { heading: 'E-posta' },
        two_step_enabled_at: { skip: 'giriş güvenliği ayarı; K3.2 yalnız kullanıcı adı, rol, e-posta sayar' },
      },
    },
  },
  tenant_settings: {
    purge: 'delete',
    export: {
      sheet: 'Ayarlar',
      columns: {
        tenant_id: TENANT,
        timezone: { heading: 'Saat dilimi' },
        created_at: ROW_TIME,
        updated_at: ROW_TIME,
        caller_id_station_user_id: NOT_IN_SETTINGS,
        caller_id_bypass_patterns: NOT_IN_SETTINGS,
        receipt_header_lines: { heading: 'Fiş üst metni' },
        receipt_footer_lines: { heading: 'Fiş alt metni' },
        packing_auto_print_enabled: NOT_IN_SETTINGS,
      },
    },
  },

  // Deleted except for the evidence rows.
  audit_logs: {
    purge: 'delete',
    keepWhen: `event_type IN ('${AUDIT_EVENTS_KEPT.join("', '")}') AND actor = '{}'::jsonb`,
    reason: 'ödeme işaretleme kanıtı (ADR-053 K7); 2 yıl sonra gece temizliği siler (K5)',
    export: { skip: 'kendi ekranında CSV indirmesi var (K3.3)' },
  },

  platform_events: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'işlem kanıtı, 2 yılda platform_purge() siler (ADR-065 K8)',
    export: PLATFORM_RECORD,
  },
  tenant_closures: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'silmenin kanıtı: kimlik, tarihler, onaylayan, tablo başına sayı (K5)',
    export: PLATFORM_RECORD,
  },
  protected_tenants: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'koruma listesi; silinen işletme burada zaten bulunamaz (K5)',
    export: PLATFORM_RECORD,
  },
  tenant_subscriptions: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'kapı kapalı kalsın; kişisel veri yok (K5)',
    export: PLATFORM_RECORD,
  },
  legal_acceptances: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'sözleşme kanıtı (ADR-057 K4)',
    export: PLATFORM_RECORD,
  },
  email_deliveries: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'kendi süresiyle silinir, 90 gün (K5)',
    export: PLATFORM_RECORD,
  },
  signup_fingerprints: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'tekrar deneme izi işletmeden uzun yaşar, 24 ay (ADR-055 K6.4)',
    export: { skip: 'platformun kayıt izi; restoran verisi taşımaz' },
  },
  signup_invites: {
    purge: 'keep',
    keepWhen: 'true',
    reason: 'kendi süresiyle silinir, 24 ay (K5)',
    export: { skip: 'platformun davet kaydı; restoran verisi taşımaz' },
  },
} as const satisfies Record<string, TenantTableRule>;

/** ADR-066 K5 — deletion order, child before parent. */
export const TENANT_PURGE_ORDER = [
  'tenant_exports',
  'trusted_devices',
  'login_challenges',
  'account_link_tokens',
  'refresh_tokens',

  'print_jobs',
  'call_logs',
  'caller_bridge_keys',
  'agents',
  'agent_registration_keys',

  'refunds',
  'payment_items',
  'payments',
  'order_item_attributes',
  'order_items',
  'order_item_batches',
  'orders',
  'order_no_counters',

  'platform_outbox',
  'platform_orders',
  'platform_product_links',
  'platform_closed_products',
  'platform_connections',

  'customer_phones',
  'customer_addresses',
  'customers',

  'product_attribute_groups',
  'category_attribute_groups',
  'product_variants',
  'products',
  'attribute_options',
  'attribute_groups',
  'categories',
  'tables',
  'areas',

  'audit_logs',
  'users',
  'tenant_settings',
] as const satisfies readonly (keyof typeof TENANT_DATA_REGISTRY)[];
