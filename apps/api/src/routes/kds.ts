import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import type { Kysely } from 'kysely';
import { withTenant, type DB, readPlatformSlipDetails, type PlatformSlipDetails } from '@restoran-pos/db';
import { platformOrderLabel } from '../delivery/texts.js';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { domainError } from '../errors.js';

export interface KdsRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
}

/**
 * KDS (Kitchen Display System) endpoints — Sprint 12 PR-2 (ADR-020).
 *
 * RBAC matrix (ADR-020 K7 + permissions.ts `kds.read`):
 *   - GET /kds/orders: admin + kitchen + cashier + waiter (ADR-026 Amd5 K7 —
 *     salt-okunur mutfak kuyruğu tüm operasyonel rollere açıldı)
 *
 * ADR-026 Amendment 5 K7 SINIRI: genişletme YALNIZ bu salt-okunur GET'i kapsar.
 * Durum değiştirme ucu `PATCH /orders/:orderId/items/:itemId/status` (orders.ts)
 * `['admin','kitchen']` olarak KALIR — garson/kasiyer kalem durumu güncelleyemez.
 *
 * Routing kuralı (ADR-020 K2): yalnız `categories.kitchen_print=true`
 * kategori altındaki kalemler. İçecek/sıcak içecek (kitchen_print=false)
 * KDS'e düşmez — bar/kasa hattı.
 *
 * State machine (ADR-020 K3, ayrı handler `PATCH /orders/:o/items/:i/status`
 * orders.ts'de): sent → preparing → ready. KDS GET filtresi bu üç status.
 *
 * Sıralama (ADR-020 K4): FIFO — `orders.created_at ASC`. UI'da "en eski sipariş
 * üstte" pattern'i.
 */
export function kdsRouter(deps: KdsRouterDeps): ExpressRouter {
  const router = Router();

  /**
   * GET /kds/orders — aktif (`status='open'`) sipariş + kitchen-routed
   * kalemleri (`order_items.status IN ('sent','preparing','ready')`,
   * `categories.kitchen_print=true`).
   *
   * Response shape:
   *   {
   *     data: {
   *       orders: [
   *         {
   *           id, orderNo, tableId, orderType, takeawayStage,
   *           tableCodeSnapshot, areaNameSnapshot, customerName,
   *           createdAt, items: [
   *             { id, productId, productName, quantity, status,
   *               note, variantNameSnapshot, createdAt }
   *           ]
   *         }
   *       ]
   *     }
   *   }
   *
   * NOT: Yalnız KDS-relevant kalem alanları döner (snapshot fiyatlar,
   * is_comped, vs. KDS işine yaramaz; UI noise azaltır). Kitchen-routed
   * kalemi olmayan order'lar response'tan filtrelenir (örn. tüm kalemler
   * içecek → KDS'e düşmez).
   */
  router.get(
    '/orders',
    authenticate(deps.accessSecret),
    // ADR-026 Amd5 K7 — salt-okunur kuyruk garsona/kasiyere açıldı. Yanıt fiyat
    // veya `is_comped` taşımaz ve garson aynı açık siparişleri `GET /orders`'ta
    // zaten görüyor → yeni PII/finansal yüzey açılmaz. YAZMA ucu değişmedi.
    authorize(['admin', 'kitchen', 'cashier', 'waiter']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;

        // ADR-041 F3a — orders RLS'li → withTenant context. İki sorgu (orders
        // ve order_items+products+categories) TEK context'te koşar; orderIds
        // ilk sorgudan türer, ikinci sorgu orders'la aynı transaction'da kalır.
        const { orders, items, options, platforms } = await withTenant(
          deps.db,
          tenantId,
          async (trx) => {
            // 1) Açık siparişleri FIFO al — `status='open'` (paid/cancelled hariç).
            //    `customer_id` LEFT JOIN ile customer.full_name çekilir (takeaway
            //    için UI ipucu); dine_in'de NULL.
            const orders = await trx
              .selectFrom('orders')
              .leftJoin('customers', (join) =>
                join
                  .onRef('customers.id', '=', 'orders.customer_id')
                  .onRef('customers.tenant_id', '=', 'orders.tenant_id'),
              )
              .select([
                'orders.id as id',
                'orders.order_no as order_no',
                'orders.table_id as table_id',
                'orders.order_type as order_type',
                'orders.takeaway_stage as takeaway_stage',
                'orders.table_code_snapshot as table_code_snapshot',
                'orders.area_name_snapshot as area_name_snapshot',
                'orders.created_at as created_at',
                'customers.full_name as customer_name',
                'orders.platform_order_id as platform_order_id',
              ])
              .where('orders.tenant_id', '=', tenantId)
              .where('orders.status', '=', 'open')
              .orderBy('orders.created_at', 'asc')
              .execute();

            if (orders.length === 0) {
              return { orders, items: [], options: [], platforms: new Map<string, PlatformSlipDetails>() };
            }

            // 2) Tüm açık siparişlerin kitchen-routed kalemlerini TEK sorguda batch
            //    fetch et (N+1 önleme). Filter:
            //      - order_id IN (...)
            //      - status IN ('sent','preparing','ready')
            //      - JOIN products → categories.kitchen_print = true
            //    NOT: order_items.product_id NULLABLE (ürün sonradan silinmiş
            //    olabilir, snapshot text korunur). product_id NULL ise category
            //    JOIN'i match etmez → kalem listede görünmez. KDS'te "ne
            //    pişireceğim" sorusu için `kitchen_print` bilinemez bir kalem
            //    güvenli default olarak gizlenir (ürün silindi ise mutfağa zaten
            //    gönderildi, KDS'te durum güncellemesi `PATCH .../status`
            //    üzerinden devam edebilir; ancak kalemin gözükmesi için aktif
            //    product gerekiyor — bu bilinçli tradeoff, ADR-020 K2 dipnotu
            //    "soft-deleted ürünler" için yan kayıt yok, raporlama kapsamı
            //    dışı).
            const orderIds = orders.map((o) => o.id);
            const items = await trx
              .selectFrom('order_items')
              // LEFT: food of a platform may match no product of ours (ADR-067 K10).
              .leftJoin('products', (join) =>
                join
                  .onRef('products.id', '=', 'order_items.product_id')
                  .onRef('products.tenant_id', '=', 'order_items.tenant_id'),
              )
              .leftJoin('categories', (join) =>
                join
                  .onRef('categories.id', '=', 'products.category_id')
                  .onRef('categories.tenant_id', '=', 'products.tenant_id'),
              )
              .select([
                'order_items.id as id',
                'order_items.order_id as order_id',
                'order_items.product_id as product_id',
                'order_items.product_name as product_name',
                'order_items.quantity as quantity',
                'order_items.status as status',
                'order_items.note as note',
                'order_items.variant_name_snapshot as variant_name_snapshot',
                'order_items.created_at as created_at',
              ])
              .where('order_items.tenant_id', '=', tenantId)
              .where('order_items.order_id', 'in', orderIds)
              .where('order_items.status', 'in', ['sent', 'preparing', 'ready'])
              .where((eb) =>
                eb.or([
                  eb('order_items.kitchen_override', '=', true),
                  eb.and([
                    eb('order_items.kitchen_override', 'is', null),
                    eb('categories.kitchen_print', '=', true),
                  ]),
                ]),
              )
              .orderBy('order_items.created_at', 'asc')
              .execute();

            // Seçilen ekstralar — kâğıt mutfak fişinde olan bilgi ekranda da olsun
            // (denetim N-141).
            const options =
              items.length > 0
                ? await trx
                    .selectFrom('order_item_attributes')
                    .select(['order_item_id', 'option_name_snapshot'])
                    .where('tenant_id', '=', tenantId)
                    .where('order_item_id', 'in', items.map((it) => it.id))
                    .orderBy('created_at', 'asc')
                    .orderBy('id', 'asc')
                    .execute()
                : [];

            // ADR-067 K9 — of a platform order the kitchen sees the number and the notes on
            // the food, never the person.
            const platforms = new Map<string, PlatformSlipDetails>();
            for (const o of orders) {
              const details = await readPlatformSlipDetails(trx, tenantId, o.platform_order_id);
              if (details !== null) platforms.set(o.id, details);
            }

            return { orders, items, options, platforms };
          },
        );

        if (orders.length === 0) {
          res.status(200).json({ data: { orders: [] } });
          return;
        }

        // 3) Items'ı order_id'ye göre grupla.
        const itemsByOrderId = new Map<
          string,
          Array<{
            id: string;
            productId: string | null;
            productName: string;
            quantity: number;
            status: string;
            note: string | null;
            variantNameSnapshot: string | null;
            options: string[];
            createdAt: string;
          }>
        >();
        const optionsByItemId = new Map<string, string[]>();
        for (const o of options) {
          const names = optionsByItemId.get(o.order_item_id) ?? [];
          names.push(o.option_name_snapshot);
          optionsByItemId.set(o.order_item_id, names);
        }
        for (const it of items) {
          const list = itemsByOrderId.get(it.order_id) ?? [];
          list.push({
            id: it.id,
            productId: it.product_id,
            productName: it.product_name,
            quantity: it.quantity,
            status: it.status,
            note: platforms.get(it.order_id)?.itemNotes.get(it.id) ?? it.note,
            variantNameSnapshot: it.variant_name_snapshot,
            options: optionsByItemId.get(it.id) ?? [],
            createdAt: it.created_at.toISOString(),
          });
          itemsByOrderId.set(it.order_id, list);
        }

        // 4) Hiç kitchen-routed kalemi olmayan order'ları filtrele (örn.
        //    tüm kalemler içecek). KDS noise azaltma.
        const result = orders.flatMap((o) => {
          const orderItems = itemsByOrderId.get(o.id);
          const platform = platforms.get(o.id);
          if (orderItems === undefined || orderItems.length === 0) return [];
          return [
            {
              id: o.id,
              orderNo: o.order_no,
              tableId: o.table_id,
              orderType: o.order_type,
              takeawayStage: o.takeaway_stage,
              tableCodeSnapshot: o.table_code_snapshot,
              areaNameSnapshot: o.area_name_snapshot,
              customerName: platform === undefined ? o.customer_name : platformOrderLabel(platform),
              createdAt: o.created_at.toISOString(),
              items: orderItems,
            },
          ];
        });

        res.status(200).json({ data: { orders: result } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  // Defansive: bilinmeyen path'lerde 404 RESOURCE_NOT_FOUND (errorHandler'a
  // domainError ile düş). Test'ler bu davranışı assert edebilir.
  router.use((_req, _res, next) => {
    return next(domainError('RESOURCE_NOT_FOUND', 404));
  });

  return router;
}
