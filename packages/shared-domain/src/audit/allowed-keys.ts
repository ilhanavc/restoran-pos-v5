import type { AuditEventType } from '@restoran-pos/shared-types';

export const ALLOWED_KEYS: Record<AuditEventType, ReadonlyArray<string>> = {
  'auth.login': ['success', 'reason_code', 'ip_hash'],
  'auth.logout': ['session_id'],
  'auth.refresh': ['rotated'],
  // ADR-002 §12.3 / §13.4 — TTL cleanup self-audit. `table` hangi tabloya
  // dokunduğumuz (`audit_logs` | `call_logs` | `print_jobs` |
  // `refresh_tokens`), batch_count toplam batch sayısı, duration_ms task süresi
  // (per-tenant log info'da, self-audit toplamı).
  //
  // ⚠️ `operation` (S136) EK ve OPSİYONEL: `refresh_tokens` task'ı satır
  // SİLMEZ, PII kolonlarını NULL'lar (`operation: 'anonymize'`). `deleted_count`
  // adı bilinçli KORUNDU — retention watchdog'unun okuduğu anahtar odur
  // (`cron/retention-watchdog.ts`), yeniden adlandırmak onu sessizce kör
  // ederdi. Üç silme task'ı `operation` yazmaz; alan yoksa "delete" varsayılır.
  'audit.purge': [
    'table',
    'operation',
    'deleted_count',
    'batch_count',
    'duration_ms',
    'cutoff_date',
  ],
  // ADR-017 — paket servis sipariş lifecycle. PII yok; sadece id'ler ve yapısal
  // sayılar. customer_id UUID (PII değil); telefon/ad payload'a yazılmaz.
  // ADR-013 Amendment 5 K6 — `price_overrides` yalnız en az bir kalem birim-
  // fiyat override taşıyorsa eklenir (dine_in create bu event'i YALNIZ o
  // durumda yazar — bugüne kadar dine_in create hiç audit üretmiyordu, cerrahi
  // kapsam: davranış yalnız override varken değişir). Dizi elemanları
  // {itemId, catalogUnitPriceCents, overrideUnitPriceCents} — CAMELCASE (JS
  // objesi olarak whitelist'ten geçmeden AYNEN yazılır, sanitizer.ts yalnız
  // deny-list taraması yapar, key rename ETMEZ — security-review bulgusu,
  // 2026-08-01). PII yok.
  'order.created': [
    'order_id',
    'type',
    'customer_id',
    'total_cents',
    'item_count',
    'planned_payment_type',
    'price_overrides',
  ],
  // `source: 'platform'` = the courier of a delivery platform, no user (ADR-067 K5).
  'order.takeaway_stage_changed': ['order_id', 'from_stage', 'to_stage', 'source'],
  // ADR-067 K13. `source`: user | auto | system | webhook | poll. `bill`: what became of the
  // bill (cancelled | on_road | delivered). `reason`: a code, ours or the platform's.
  'platform_order.accepted': ['platform_order_id', 'order_id', 'platform', 'source', 'total_cents'],
  'platform_order.rejected': ['platform_order_id', 'platform', 'source', 'reason'],
  'platform_order.expired': ['platform_order_id', 'platform', 'source', 'reason'],
  'platform_order.cancelled_by_platform': ['platform_order_id', 'order_id', 'platform', 'source', 'reason', 'bill'],
  'platform_order.cancelled_by_us': ['platform_order_id', 'order_id', 'platform', 'source', 'reason', 'bill'],
  'platform_order.closed_on_road': ['platform_order_id', 'order_id', 'platform'],
  'platform_order.contact_erased': ['platform_order_id', 'platform'],
  // `product_id: null` = the link was taken away.
  'platform_product_link.changed': ['connection_id', 'platform', 'external_product_id', 'product_id', 'variant_id'],
  // The shop's number and the key itself are never written here.
  'platform_connection.created': ['connection_id', 'platform'],
  'platform_connection.status_changed': ['connection_id', 'platform', 'from_status', 'to_status'],
  'platform_connection.credentials_changed': ['connection_id', 'platform'],
  'platform_connection.auto_accept_changed': ['connection_id', 'platform', 'auto_accept', 'prep_minutes'],
  'platform_connection.close_when_offline_changed': ['connection_id', 'platform', 'close_when_offline'],
  // `reason`: `printers_offline` or `paused`; for the opening `printers_back`, `switched_off` or `pause_over`.
  'platform_connection.shop_closed': ['connection_id', 'platform', 'reason'],
  'platform_connection.shop_opened': ['connection_id', 'platform', 'reason'],
  // `paused_until: null` = the break was ended by hand.
  'platform_connection.pause_changed': ['connection_id', 'platform', 'paused_until'],
  // The names are those of the menu. `reopen_at: null` = until somebody opens it; `reason`: `staff` or `time`.
  'platform_connection.product_closed': ['connection_id', 'platform', 'external_product_id', 'product_name', 'reopen_at'],
  'platform_connection.product_opened': ['connection_id', 'platform', 'external_product_id', 'product_name', 'reason'],
  // ADR-014 Amd1 K4 — auto: son-canlı-kalem iptalinde otomatik sipariş iptali
  // işareti (boolean); trigger_item_id: tetikleyen kalem UUID'si. PII değil.
  // `reason`: ADR-027 Amd2 K12 — iptal sebebi ENUM kodu (customer_left |
  // wrong_table | wrong_order | test_entry | other). Serbest metin YOK →
  // PII riski yok. Otomatik iptal (auto:true) yolunda null.
  'order.cancelled': ['order_id', 'auto', 'trigger_item_id', 'reason'],
  // `payments`: [{ type, amount_cents }] of a delivery platform's order (ADR-067 K3).
  // `asked_*` / `received_*`: what the platform named for the door and what the counter says
  // came back (ADR-067 Amd9).
  'order.paid': ['order_id', 'payment_type', 'amount_cents', 'payments', 'asked_cents', 'asked_type', 'received_cents', 'received_type'],
  // Session 53 — müşteri ata/kaldır. UUID (PII değil); ad/telefon yazılmaz.
  'order.customer_assigned': ['order_id', 'customer_id_before', 'customer_id_after'],
  // ADR-028 — masayı değiştir. UUID + kanonik masa etiketi (ör. "Masa 5");
  // müşteri/telefon/adres PII YAZILMAZ. from/to = kaynak/hedef masa.
  'order.table_changed': [
    'from_table_id',
    'to_table_id',
    'from_table_code',
    'to_table_code',
  ],
  // ADR-029 — adisyon birleştir. UUID + kaynak masa etiketi (source_table_code,
  // ör. "Masa 5") + integer sayaç/tutarlar; müşteri/telefon/adres PII YAZILMAZ.
  // source/target = kaynak (absorbe edilen) / hedef (hayatta kalan) sipariş+masa.
  'order.merged': [
    'source_order_id',
    'target_order_id',
    'source_table_id',
    'target_table_id',
    'source_table_code',
    'moved_item_count',
    'old_total_cents',
    'new_total_cents',
  ],
  // ADR-064 K6 — discount on the whole bill. No PII; who gave it is the actor of the
  // record. `total_cents` = what is left to pay after the change.
  'order.discount_applied': [
    'order_id',
    'discount_type',
    'discount_value',
    'discount_cents',
    'discount_type_before',
    'discount_value_before',
    'discount_cents_before',
    'total_cents',
  ],
  'order.discount_removed': [
    'order_id',
    'discount_type',
    'discount_value',
    'discount_cents',
    'discount_type_before',
    'discount_value_before',
    'discount_cents_before',
    'total_cents',
  ],
  // ADR-035 S11 — ürün-bazlı adisyon taşıma (tek kalem başka masaya). UUID +
  // kanonik masa etiketleri (from/to_table_code, ör. "Masa 5") + integer
  // adet/tutar; müşteri/telefon/adres PII YAZILMAZ. `source_closed` = kaynak
  // adisyon bu taşımayla boşalıp `merged` olduysa true (S8) — bu bayrak
  // sayesinde AYRI bir `order.merged` olayı yazılmaz.
  'order_item.moved': [
    'order_item_id',
    'product_id',
    'from_order_id',
    'to_order_id',
    'from_table_id',
    'to_table_id',
    'from_table_code',
    'to_table_code',
    'quantity',
    'amount_cents',
    'source_closed',
    'target_created',
  ],
  // ADR-013 Amendment 5 K6 — POST /orders/:id/items (add-items) batch'i,
  // YALNIZ en az bir kalem birim-fiyat override taşıyorsa yazılır (K4 herkese-
  // açık + sınırsız yetkinin tek kontrolü audit'tir). `order_item.updated`
  // KULLANILMAZ (RED — hiç var olmamış bir "düzenleme" geçmişi uydurur, bu
  // kalemler YENİ ekleniyor). Dizi elemanları {itemId, catalogUnitPriceCents,
  // overrideUnitPriceCents} — camelCase (bkz. `order.created` yorumu). PII yok.
  'order_item.created': ['order_id', 'item_count', 'price_overrides'],
  // ADR-020 K3 (Sprint 12 PR-2) — KDS item status transition. PII yok; UUID +
  // enum literal (status_before/after). `product_id` forensic için (raporlama:
  // hangi ürün hazırlık aşamasında ne kadar zaman geçirdi).
  'order_item.status_changed': [
    'order_id',
    'order_item_id',
    'product_id',
    'status_before',
    'status_after',
  ],
  // ADR-024 K2 (Session 70) — ikram (comp) toggle. PII yok; UUID + boolean +
  // integer literal. `product_id` forensic için (hangi ürün ne kadar ikram
  // edildi). `amount_cents` = is_comped değiştiği item'ın total_cents'i (parasal
  // etki kanıtı). comp_reason kolonu YOK (v5.1 forward-ref) → yazılmaz.
  'order_item.comped': [
    'order_id',
    'order_item_id',
    'product_id',
    'is_comped_before',
    'is_comped_after',
    'amount_cents',
  ],
  // ADR-024 K2 — kalem void (status='cancelled'). PII yok; UUID + enum + integer.
  // `amount_cents` = iptal edilen item'ın total_cents'i.
  'order_item.voided': [
    'order_id',
    'order_item_id',
    'product_id',
    'status_before',
    'amount_cents',
  ],
  // ADR-013 Amd3 K5 — kalem detay değişimi (adet/porsiyon/birim fiyat).
  // Yalnız GERÇEKTEN değişen alanlar yazılır; before/after çiftleri parasal
  // sapmanın denetim izidir (K3 herkese açık + K4 sınırsız → tek kontrol bu).
  'order_item.updated': [
    'order_id',
    'order_item_id',
    'product_id',
    'quantity_before',
    'quantity_after',
    'unit_price_cents_before',
    'unit_price_cents_after',
    'variant_id_before',
    'variant_id_after',
    'total_cents_before',
    'total_cents_after',
  ],
  // ADR-024 K2 — payment.created whitelist DOLDURULDU (boştu → tüm payload
  // düşüyordu). PII yok; UUID + enum + integer + boolean. `operation` parasal
  // niyet (pay/pay_and_close), `order_closed` close transition gerçekleşti mi.
  'payment.created': [
    'order_id',
    'payment_id',
    'payment_type',
    'payment_scope',
    'amount_cents',
    'operation',
    'order_closed',
  ],
  // ADR-063 K5 — iade. PII yok; UUID + enum + integer. `refund_reason_code` enum
  // (serbest metin YOK), `remaining_cents` = bu ödemede iade edilebilir kalan.
  'payment.refunded': [
    'order_id',
    'payment_id',
    'refund_id',
    'payment_type',
    'refund_type',
    'amount_cents',
    'refund_reason_code',
    'remaining_cents',
  ],
  // ADR-033 K6 — ödeme void. PII yok; UUID + enum + integer + boolean.
  // `void_reason_code` zorunlu enum (serbest metin YOK); `order_reopened` bu
  // void'in masayı yeniden açıp açmadığı (paid→open). amount_cents = void'lenen
  // ödeme tutarı (parasal reversal kanıtı).
  'payment.voided': [
    'order_id',
    'payment_id',
    'payment_type',
    'amount_cents',
    'void_reason_code',
    'order_reopened',
  ],
  // ADR-033 K6 — masa/adisyon reopen (paid→open, void'in sonucu). UUID + kanonik
  // masa etiketi (table_code, ör. "Masa 5") + enum + integer. Müşteri/telefon/
  // adres PII YAZILMAZ (order.table_changed/merged paritesi). previous_status
  // her zaman 'paid' (yalnız paid order reopen olur); payable_cents = order.total_cents.
  'order.reopened': [
    'order_id',
    'table_id',
    'table_code',
    'previous_status',
    'payable_cents',
  ],
  // ADR-002 §10 user lifecycle audit. PII (email, name) DENY_LIST üzerinden bloklu;
  // burada sadece yapısal alanlar — role değişimi, hangi alanların değiştiği (key list,
  // değer DEĞİL), self-action flag, target user id. `email`/`name` whitelist'e EKLENMEZ
  // — DENY_LIST'te kayıtlı, sanitize() throw eder.
  'user.created': ['target_user_id', 'role'],
  // `via: 'email_link'` — changed through an emailed link (ADR-061 K5).
  'user.updated': ['target_user_id', 'changed_fields', 'role_before', 'role_after', 'via'],
  'user.deleted': ['target_user_id', 'revoked_token_count', 'soft_delete'],
  'user.two_step_enabled': ['target_user_id'],
  // The last four only from the support tool (`scripts/two-step-off.ts`, ADR-062 K3);
  // `reason_code` and `verified_via` are enum codes, never free text.
  'user.two_step_disabled': ['target_user_id', 'via', 'operator', 'reason_code', 'verified_via'],
  // ADR-003 §8.6 product lifecycle (Görev 18). Yapısal alanlar; ürün/varyant
  // adı PII değildir ama snapshot kuralı (§7) gereği serbest metni event payload'a
  // YAZMIYORUZ — sadece id'ler + counters + sanitized field key list.
  'product.created': ['product_id', 'category_id', 'variants_count'],
  'product.updated': ['product_id', 'changed_fields', 'variants_added', 'variants_updated', 'variants_deleted'],
  'product.deleted': ['product_id', 'soft_delete', 'variants_cascade_count'],
  // Sprint 4 Görev 19 — table lifecycle audit. Yapısal alanlar; masa kodu (`code`)
  // PII değil ama snapshot kuralı (§7) gereği serbest metni payload'a yazmıyoruz.
  // Sadece id'ler, değiştirilen alan key listesi ve before/after sayısal değerler.
  'table.created': ['table_id', 'code', 'capacity'],
  'table.updated': ['table_id', 'changed_fields', 'code_before', 'code_after', 'capacity_before', 'capacity_after'],
  // Session 53b (ADR-003 + ADR-009 Amendment 2026-05-05) — tables artık hard
  // delete; `soft_delete` payload alanı çıkarıldı. Eski audit_logs satırları
  // payload'larını korur (sanitize geriye dönük uyumlu).
  'table.deleted': ['table_id'],
  // Sprint 4 Görev 20 — menu category lifecycle audit. Yapısal alanlar; kategori
  // adı PII değil ama snapshot kuralı (§7) gereği serbest metni payload'a
  // yazmıyoruz. Sadece id'ler, değiştirilen alan key listesi ve before/after
  // sayısal/string değerler.
  'menu_category.updated': [
    'category_id',
    'changed_fields',
    'name_before',
    'name_after',
    'sort_order_before',
    'sort_order_after',
    'icon_before',
    'icon_after',
    'color_before',
    'color_after',
  ],
  'menu_category.deleted': ['category_id', 'soft_delete'],
  // Sprint 8c PR-E4 — bulk ürün sıralama. Sadece sayım; productIds payload'a
  // yazılmaz (snapshot kuralı, §7).
  'menu_category.products_reordered': ['category_id', 'count'],
  // Session 85 — kategori bulk-reorder: top-level, yalnız sayım (category_id yok).
  'menu_category.reordered': ['count'],
  // Sprint 5 Görev 23 — area lifecycle (ADR-009). Yapısal alanlar; bölge adı
  // PII değil ama snapshot kuralı (§7) gereği serbest metni payload'a yazmıyoruz.
  // DELETE: `tables_unlinked_count` Domain service Karar 5 cascade NULL sayısı.
  'area.created': ['area_id', 'name', 'sort_order'],
  'area.updated': [
    'area_id',
    'changed_fields',
    'name_before',
    'name_after',
    'sort_order_before',
    'sort_order_after',
  ],
  // Session 53b (ADR-003 + ADR-009 Amendment 2026-05-05) — areas artık hard
  // delete; `soft_delete` payload alanı çıkarıldı. `tables_unlinked_count`
  // Domain service Karar 5 cascade NULL sayısı KORUNUR.
  'area.deleted': ['area_id', 'tables_unlinked_count'],
  // Sprint 8c PR-C — sync-tables sonucu. Sadece sayım; üretilen kodlar/silinen
  // id'ler payload'a yazılmaz (snapshot kuralı, §7).
  'area_tables.added': ['area_id', 'created'],
  'area_tables.removed': ['area_id', 'removed'],
  // Sprint 5 Görev 23 — table-area assignment (PATCH /tables/:id/area).
  // Sadece id'ler ve before/after; tablo kodu / bölge adı yazılmaz.
  'table.area_assigned': ['table_id', 'area_id_before', 'area_id_after'],
  // Sprint 6 Görev 24 + ADR-015 — tenant settings PATCH (admin only). MVP scope:
  // sadece `timezone`. `changed_fields` hangi alanların değiştiğini, before/after
  // da değer geçişini taşır. PII yok; tenant.name read-only.
  // Migration 026 ile `business_day_cutoff_hour_*` çıkarıldı.
  'tenant_settings.updated': [
    'tenant_id',
    'changed_fields',
    'timezone_before',
    'timezone_after',
    // ADR-016 §11 — Caller ID istasyon ataması ve bypass pattern listesi.
    // Pattern listesi serbest metin (regex) ama PII değil; before/after sayım için
    // count olarak yazılır (regex string'leri sanitize edilir).
    'caller_id_station_user_id_before',
    'caller_id_station_user_id_after',
    'caller_id_bypass_patterns_count_before',
    'caller_id_bypass_patterns_count_after',
  ],
  // ADR-045 K2 — işletmenin kendi fiş metni (işletme verisi, müşteri PII'si
  // DEĞİL; ekran müşteri bilgisi yazılmamasını uyarır, K6.6). Satırlar
  // dizi olarak saklanır; null = varsayılan metin.
  'tenant_settings.receipt_updated': [
    'tenant_id',
    'changed_fields',
    'receipt_header_lines_before',
    'receipt_header_lines_after',
    'receipt_footer_lines_before',
    'receipt_footer_lines_after',
    'packing_auto_print_enabled_before',
    'packing_auto_print_enabled_after',
  ],
  // ADR-015 Karar 10 — cutoff_hour DROP migration'ı öncesinde forensic snapshot.
  'tenant_settings.cutoff_deprecated': [
    'tenant_id',
    'business_day_cutoff_hour',
    'reason',
  ],
  // Sprint 8c PR-F1 — attribute groups & options (ADR-012). Yapısal alanlar;
  // serbest metin (name) created event'inde id ile birlikte saklanıyor (PII
  // değil, snapshot kuralı § ile uyumlu — name domain-public). updated event'i
  // sadece changes envelope'ı taşır (key list, before/after pair'leri).
  'attribute_group.created': [
    'groupId',
    'name',
    'selectionType',
    'isRequired',
    'sortOrder',
  ],
  'attribute_group.updated': ['groupId', 'changes'],
  'attribute_group.deleted': [
    'groupId',
    'optionsCascadeCount',
    'categoryLinksRemoved',
    'productLinksRemoved',
  ],
  'attribute_option.created': [
    'groupId',
    'optionId',
    'name',
    'extraPriceCents',
    'isDefault',
    'sortOrder',
  ],
  'attribute_option.updated': ['groupId', 'optionId', 'changes'],
  'attribute_option.deleted': ['groupId', 'optionId'],
  // Link event'leri sadece id'ler + sort_order; serbest metin yok.
  'category_attributes.assigned': ['categoryId', 'groupId', 'sortOrder'],
  'category_attributes.unassigned': ['categoryId', 'groupId'],
  'product_attributes.assigned': ['productId', 'groupId', 'sortOrder'],
  'product_attributes.unassigned': ['productId', 'groupId'],
  // ADR-016 §11 — müşteri lifecycle. PII (full_name, telefon, adres) DENY_LIST
  // ile bloklu; payload sadece id'ler + yapısal sayılar + changed_fields key list.
  'customer.created': ['customer_id', 'phones_count', 'addresses_count'],
  'customer.updated': ['customer_id', 'changed_fields', 'phones_count', 'addresses_count'],
  'customer.deleted': ['customer_id', 'soft_delete'],
  'customer.blacklisted': ['customer_id', 'reason_length'],
  'customer.unblacklisted': ['customer_id'],
  'customer_import.completed': ['total_rows', 'created', 'errors', 'preview_token'],
  'customer_export.completed': ['rows_count', 'format'],
  // PR-8c-3d — toplu hard delete (admin). Tek event, sadece sayım; id'ler PII
  // değil ama snapshot kuralı (§7) gereği uuid listesi audit'e yazılmaz.
  'customer.bulk_deleted': ['ids_count', 'requested_count'],
  // ADR-038 — müşteri sipariş geçmişi OKUMA izi (KVKK m.12).
  //   customer_id  → geçmişi görüntülenen müşteri (aktör `actor_user_id`
  //                  kolonunda; payload'a kopyalanmaz).
  //   items_count  → dönen satır sayısı (toplu hasat girişimi bu sayının
  //                  tekrarından okunur).
  //   paged        → istek bir cursor taşıyordu mu (ilk sayfa mı, derin
  //                  sayfalama mı ayrımı).
  // Müşteri adı/telefon/adres YAZILMAZ (DENY_LIST zaten bloklar).
  'customer.history_viewed': ['customer_id', 'items_count', 'paged'],
  // ADR-039 (security-review MAJOR) — iletişim bilgisi mutasyonları.
  //   customer_id            → hangi müşteri (aktör `actor_user_id` kolonunda)
  //   phone_id / address_id  → hangi KAYIT (numaranın/adresin kendisi DEĞİL;
  //                            DENY_LIST 'phone'/'address'/'raw_phone' zaten
  //                            bloklar — buradaki `*_id` anahtarları o kümeye
  //                            girmez, bilinçli isimlendirme)
  //   is_primary / is_default→ birincil/varsayılan işareti taşıyor muydu
  //                            (silmede "hangi numarayı kaybettik" sorusunun
  //                            PII'siz tek cevabı)
  //   changed_fields         → adres güncellemesinde DEĞİŞEN alan ADLARI
  //                            (değerleri değil)
  //   remaining_count        → işlemden SONRA kalan telefon/adres sayısı;
  //                            "müşterinin tüm numaraları tek tek silinmiş"
  //                            örüntüsü bu sayının düşüşünden okunur
  'customer.phone_added': ['customer_id', 'phone_id', 'is_primary'],
  'customer.phone_removed': ['customer_id', 'phone_id', 'remaining_count'],
  'customer.address_added': ['customer_id', 'address_id', 'is_default'],
  'customer.address_updated': ['customer_id', 'address_id', 'changed_fields'],
  'customer.address_removed': ['customer_id', 'address_id', 'remaining_count'],
  // ADR-021 (Sprint 14 PR-4b1) — CSV export. report_name kebab-case rapor adı,
  // query_string serialize edilmiş raw query (PII içermez — sadece range/limit/role/
  // format vb.); row_count satır sayısı (operator forensic), filename indirilen dosya
  // adı (slug + tarih, PII değil). PII deny-list (phone/email/address vb.) sanitize
  // tarafında throw eder; query_string içine düşmüş bir PII (çağrı sahibi yanlışlıkla
  // ?phone=... gönderirse) deny-list'te değil ama serialize edilmiş tek string olarak
  // tutulur — operator gözden geçirebilir. ADR-021 v2'de daha sıkı validation gerekir.
  'reports.csv_export': ['report_name', 'query_string', 'row_count', 'filename'],
  // ADR-032 Amd2 K11 — yazıcı istasyon etiketi (display_name) değişimi. PII yok:
  // display_name = equipment label ("Fırın"/"Izgara"/"Kasa"), müşteri verisi
  // değil (deny-list exact-match'e takılmaz). before/after değer + changed_fields
  // key list. Ham API anahtarı bu payload'a ASLA girmez (K11).
  'printer.updated': [
    'printer_id',
    'changed_fields',
    'display_name_before',
    'display_name_after',
  ],
  // ADR-004 Amd14 K1 — ajan kilitleme izi. `display_name` ekipman etiketi
  // (IZGARA/FIRIN/KASA), `revoke_reason` ekipman-düzeyi gerekçe metni
  // ("çalınan PC", "kurulum artığı") — ikisi de PII değil ve
  // `audit_logs_payload_no_pii` deny-list'inde yok. Ham API anahtarı ya da
  // `device_fingerprint` bu payload'a ASLA girmez.
  'printer.revoked': ['printer_id', 'display_name', 'revoke_reason'],
  // ADR-004 Amd14 K1 — geri alma izi. `previous_revoke_reason` SABIT
  // LISTEDEN gelir (PRINTER_REVOKE_REASONS), serbest metin degil -> PII yok.
  'printer.unrevoked': ['printer_id', 'display_name', 'previous_revoke_reason'],
  // ADR-044 K2 — kayıt anahtarı rotasyonu izi.
  //
  // 🔴 Payload'da yalnız YENİ ANAHTAR SATIRININ id'si vardır — anahtarın
  // kendisi, hash'i ya da herhangi bir PARÇASI ASLA yazılmaz. `grace_until`
  // eski anahtarın son geçerlilik anı, `affected_key_count` ise `valid_until`
  // yazılan eski satır sayısı (rotasyonun gerçekten koştuğunun ölçüsü).
  // `tenant_id` payload'a girmez: `audit_logs` satırının kendi kolonu.
  //
  // ⚠️ Olay adı snake_case ZORUNLU: `audit_logs.event_type` kısıtı bir enum
  // listesi değil DESEN — `^[a-z_]+\.[a-z_]+$` (`000_init.sql:361`). camelCase
  // bir ad (ör. `printer.registrationKeyRotated`) CHECK'e takılır ve yazım
  // çalışma anında patlar; typecheck bunu yakalamaz.
  // ADR-044 Amd1 K2 — kaldırılan kaydın KİMLİĞİ denetim izinde kalır;
  // satır silindiği için başka hiçbir yerden geri okunamaz.
  'printer.removed': ['printer_id', 'display_name', 'device_fingerprint'],
  'printer.registration_key_rotated': [
    'registration_key_id',
    'grace_until',
    'affected_key_count',
  ],
  // ADR-052 K3.4 — Caller ID bridge key lifecycle (`caller-bridge-key.ts`).
  //
  // 🔴 Only the key ROW id, the grace end and the affected row count. The key
  // itself, its SHA-256 hash or any part of it is NEVER written. `tenant_id`
  // is the audit row's own column.
  //   key_issued  → bridge_key_id (new row)
  //   key_rotated → bridge_key_id (new row) · valid_until (old rows' grace
  //                 end) · affected_key_count (old rows given valid_until)
  //   key_revoked → bridge_key_id (after-grace: the new key whose
  //                 last_used_at proved the switch; absent for --now) ·
  //                 affected_key_count (rows revoked)
  'caller_bridge.key_issued': ['bridge_key_id'],
  'caller_bridge.key_rotated': ['bridge_key_id', 'valid_until', 'affected_key_count'],
  'caller_bridge.key_revoked': ['bridge_key_id', 'affected_key_count'],
  // ADR-053 K7 — subscription lifecycle. `tenant_id` is the audit row's own
  // column; no personal data (no IBAN, name, e-mail — K6.2 rejects an IBAN-like
  // reference before it gets here). Money only as integer kuruş (`amount_cents`).
  // `operator` + `via` (`ops_script` | `platform`, ADR-065) identify the manual
  // change; `actor_user_id` is NULL, a platform operator is not a `users` row. The mig 075 backfill
  // writes `created` with `via: 'migration'`.
  //   locked → written INSIDE `lock_subscription()` (mig 075); its keys are
  //            asserted against this list by a DB test.
  'subscription.created': ['status', 'trial_ends_at', 'via', 'operator'],
  'subscription.trial_extended': ['before', 'after', 'days', 'via', 'operator'],
  'subscription.payment_recorded': [
    'amount_cents',
    'method',
    'reference',
    'paid_until_before',
    'paid_until_after',
    'via',
    'operator',
  ],
  'subscription.locked': ['reason', 'forced', 'open_order_count', 'due_at'],
  'subscription.unlocked': ['to', 'trial_ends_at', 'paid_until', 'via', 'operator'],
  // `reason_code` is an ENUM CODE, never free text (security review
  // 2026-11-30): reference_customer | demo | goodwill | other. `operator` (all
  // events above) is a fixed operator HANDLE, never a person's name; the ops
  // script (PR-4) enforces both, and `reference` gets the K6.2 validation there.
  'subscription.complimentary_set': ['status_before', 'reason_code', 'via', 'operator'],
  // ADR-055 K8.1 — written INSIDE `signup_complete()` (mig 079); its keys are
  // asserted against this list by a DB test. `via` is always 'signup',
  // `mode` 'invite' | 'open'. No personal data (no name, e-mail, IP).
  'tenant.created': ['via', 'mode'],
  // ADR-066 K3.13 — the export row is `entity_id`; nothing is counted yet at the request.
  'tenant.export_requested': [],
  'tenant.export_downloaded': ['row_count', 'size_bytes', 'download_no'],
  // ADR-066 K8 — `operator` is a fixed handle, `reason` an enum code. These rows survive
  // the deletion (K5): no personal data of the business may ever be added here.
  'tenant.closure_confirmed': ['operator'],
  'tenant.closure_cancelled': ['operator', 'reopened'],
  'tenant.closure_held': ['operator', 'held', 'reason'],
  // A warning given by phone, letter or in person (K2.4); `way` is an enum code.
  'tenant.closure_notice_recorded': ['operator', 'kind', 'day', 'way'],
  'tenant.closed': [],
  'tenant.purged': ['row_count'],
  // ADR-032 Amd2 K3/K11 — istasyon atama diff'i. PII yok: station_kind enum
  // (kitchen|grill), category id'leri UUID (PII değil). added = bu istasyona
  // alınan; removed = taban istasyona (NULL) dönen. count'lar UI onay özeti için.
  'printer.categories_assigned': [
    'printer_id',
    'station_kind',
    'added_category_ids',
    'removed_category_ids',
    'added_count',
    'removed_count',
  ],
};
