import type { RequestHandler } from 'express';
import { z, type ZodTypeAny } from 'zod';

export function validateBody<S extends ZodTypeAny>(
  schema: S,
): RequestHandler<unknown, unknown, z.infer<S>> {
  return (req, _res, next) => {
    // Gövdesiz istek (Content-Type yok → Express `req.body`'yi undefined bırakır):
    // tamamen-opsiyonel şemalar (ör. RefreshRequestSchema, mobil cookie-less
    // refresh) `{}` ile geçerli olmalı; zorunlu alanlı şemalar `{}`'da yine
    // reddedilir (davranış birebir). ADR-002 §2.1 mobil body-refresh fix.
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      return void next(result.error);
    }
    req.body = result.data;
    next();
  };
}

/**
 * Path parameter doğrulayıcı — `validateBody` simetriği. Zod hatası
 * `errorHandler` üzerinden 400 VALIDATION_ERROR'a map edilir (errors.ts §ZodError).
 *
 * Middleware sırası: `authenticate → authorize → validateParams → handler`.
 * Auth'tan SONRA çağrılır; başarısız UUID parse'ı authentication'dan önce
 * 400 dönerse endpoint'in varlığı sızdırılır (info disclosure). Yetkisiz istek
 * yine 401/403 alır, yetkili istek malformed param için 400 alır.
 */
export function validateParams<S extends ZodTypeAny>(
  schema: S,
): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      return void next(result.error);
    }
    // req.params Express tarafından readonly Record<string,string>; merge atomik.
    Object.assign(req.params, result.data);
    next();
  };
}

/**
 * Query string doğrulayıcı — `validateBody` simetriği. Zod parse sonucu
 * `req.query`'nin YERİNE konur (varsayılanlar + coerce edilmiş tipler).
 * Express 5'te `req.query` her okumada yeniden ayrıştıran bir getter'dır:
 * nesneye `Object.assign` ile yazmak sessizce kaybolurdu (denetim N-114). Hata
 * `errorHandler` üzerinden 400 VALIDATION_ERROR'a map edilir.
 */
export function validateQuery<S extends ZodTypeAny>(
  schema: S,
): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return void next(result.error);
    }
    Object.defineProperty(req, 'query', {
      value: { ...req.query, ...result.data },
      configurable: true,
      enumerable: true,
      writable: true,
    });
    next();
  };
}

/**
 * Tek `id` UUID path parametresi — yaygın kalıp (`/:id`, `/:id/...`).
 * Yeni route'lar için varsayılan; özel format gerekiyorsa route inline tanımlar.
 */
export const idParamSchema = z.object({
  id: z.string().uuid(),
});

/**
 * Tek `orderId` UUID path parametresi (`/:orderId/...` alt-route'ları).
 * `idParamSchema` ikizi; sadece param anahtarı farklı (ADR-028 move route).
 */
export const orderIdParamSchema = z.object({
  orderId: z.string().uuid(),
});

/**
 * Tek `sourceOrderId` UUID path parametresi (`POST /orders/:sourceOrderId/merge`).
 * `orderIdParamSchema` ikizi; sadece param anahtarı farklı (ADR-029 merge route).
 */
export const sourceOrderIdParamSchema = z.object({
  sourceOrderId: z.string().uuid(),
});

/**
 * `orderId` + `itemId` UUID çifti
 * (`POST /orders/:orderId/items/:itemId/move` — ADR-035 kalem taşıma).
 * UUID doğrulaması burada yapılmazsa bozuk path parametresi repo sorgusunda
 * Postgres 22P02'ye düşer (400 yerine 500).
 */
export const orderItemParamSchema = z.object({
  orderId: z.string().uuid(),
  itemId: z.string().uuid(),
});

/**
 * `id` (grup) + `optId` (seçenek) UUID çifti
 * (`/attribute-groups/:id/options/:optId` — ADR-012).
 * `orderItemParamSchema` ikizi; aynı 22P02 gerekçesi geçerli.
 */
export const attributeOptionParamSchema = z.object({
  id: z.string().uuid(),
  optId: z.string().uuid(),
});

/**
 * `id` (kategori veya ürün) + `groupId` UUID çifti — attribute group link
 * route'ları (`/menu/categories/:id/attribute-groups/:groupId` ve
 * `/products/:id/attribute-groups/:groupId`, ADR-012). Parent `:id`
 * `mergeParams` ile miras alınır, bu yüzden ikisi tek şemada doğrulanır.
 */
export const attributeLinkParamSchema = z.object({
  id: z.string().uuid(),
  groupId: z.string().uuid(),
});
