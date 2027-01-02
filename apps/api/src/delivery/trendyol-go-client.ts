import { openSecret, sealSecret } from '../platform/secret-seal.js';
import { z } from 'zod';
import type { DeliveryConnection, PlatformOrderWork } from '@restoran-pos/db';
import { isWorkingTime } from '@restoran-pos/shared-domain';
import { answerForStatus, type PlatformAnswer, type PlatformClient, type StageNews } from './answer.js';
import { CREDENTIALS_KEY_VERSION, type TrendyolGoConfig } from './config.js';
import { DeliveryPlatformError, callPlatform, parseJson, type PlatformResponse } from './http.js';
import { platformReason } from './reasons.js';
import { TrendyolGoPackageSchema, parseBody, type TrendyolGoPackageBody } from './schemas.js';
import type { MenuOnPlatform } from './product-sales.js';
import type { LookAtShop } from './shop-guard.js';

export { DeliveryPlatformError } from './http.js';

export interface TrendyolGoCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

type Row = Pick<DeliveryConnection, 'tenantId' | 'connectionId'>;
const purpose = (row: Row) =>
  ({ use: 'delivery', platform: 'trendyol_go', tenantId: row.tenantId, connectionId: row.connectionId }) as const;

export function sealTrendyolGoCredentials(key: Buffer, row: Row, credentials: TrendyolGoCredentials): string {
  return sealSecret(key, Buffer.from(JSON.stringify([credentials.apiKey, credentials.apiSecret]), 'utf8'), purpose(row));
}

function openCredentials(key: Buffer, connection: DeliveryConnection): TrendyolGoCredentials {
  const opened =
    connection.credentialsSealed === null || connection.credentialsKeyVersion !== CREDENTIALS_KEY_VERSION
      ? null
      : openSecret(key, connection.credentialsSealed, purpose(connection));
  if (opened === null) throw new DeliveryPlatformError('CREDENTIALS_UNREADABLE');
  const [apiKey, apiSecret] = JSON.parse(opened.toString('utf8')) as [string, string];
  return { apiKey, apiSecret };
}

type Deps = { config: TrendyolGoConfig; fetch: typeof fetch };
type CallOptions = { timeoutMs: number; maxBytes: number; put?: object };

const callPackages = (deps: Deps, connection: DeliveryConnection, path: string, o: CallOptions): Promise<PlatformResponse> =>
  callSupplier(deps, connection.externalSupplierId ?? '', openCredentials(deps.config.credentialsKey, connection), 'order', path, o);
const call = (deps: Deps, connection: DeliveryConnection, path: string, o: CallOptions): Promise<PlatformResponse> =>
  callPackages(deps, connection, `packages/${path}`, o);

async function callSupplier(
  deps: Deps,
  supplierId: string,
  { apiKey, apiSecret }: TrendyolGoCredentials,
  area: 'order' | 'store' | 'product',
  path: string,
  o: CallOptions,
): Promise<PlatformResponse> {
  // It goes into the path, like the package id the caller checked.
  if (!/^\d{1,20}$/.test(supplierId)) throw new DeliveryPlatformError('SUPPLIER_ID_INVALID');
  return callPlatform({
    fetch: deps.fetch,
    url: `${deps.config.apiUrl}/${area}/meal/suppliers/${supplierId}/${path}`,
    timeoutMs: o.timeoutMs,
    maxBytes: o.maxBytes,
    headers: {
      authorization: `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, 'utf8').toString('base64')}`,
      'user-agent': `${supplierId} - RestoranPOS`,
      'x-agentname': 'RestoranPOS',
      'x-executor-user': deps.config.executorEmail,
      accept: 'application/json',
      ...(o.put === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(o.put === undefined ? {} : { method: 'PUT', body: JSON.stringify(o.put) }),
  });
}

/**
 * K6.1 — the order as the platform knows it, read with the key of THIS restaurant. The
 * webhook is only a hint: its content is never used, so a forged one shows nothing.
 */
export async function fetchTrendyolGoPackage(deps: Deps, connection: DeliveryConnection, packageId: string): Promise<TrendyolGoPackageBody> {
  const { status, text } = await call(deps, connection, packageId, { timeoutMs: 3_000, maxBytes: 256 * 1024 });
  if (status !== 200) throw new DeliveryPlatformError(`HTTP_${String(status)}`);
  const body = parseJson(text);
  // The documentation shows the list only; one package may come in the same envelope.
  const envelope = body as { content?: unknown } | null;
  const found: unknown = Array.isArray(envelope?.content)
    ? envelope.content.find((p: unknown) => (p as { id?: unknown } | null)?.id === packageId)
    : body;
  const order = readTrendyolGoPackage(connection, found);
  if (order.id !== packageId) throw new DeliveryPlatformError('OTHER_SHOP');
  return order;
}

const ListSchema = z.object({ content: z.array(z.unknown()), totalPages: z.number().int().nullish() });
/** 2,000 packages of one shop: a day of a very busy one, the longest we look back. */
const MAX_LIST_PAGES = 40;

/** K7 — every package of this shop that changed since `from`, as the platform sent it. No end: their clock may be ahead of ours. `isCut`: there was more; what was read counts all the same. */
export async function fetchTrendyolGoChanges(deps: Deps, connection: DeliveryConnection, from: Date): Promise<{ packages: unknown[]; isCut: boolean }> {
  const found: unknown[] = [];
  for (let page = 0; ; page += 1) {
    if (page >= MAX_LIST_PAGES) return { packages: found, isCut: true };
    const query = new URLSearchParams({
      storeId: connection.externalVendorId, packageModificationStartDate: String(from.getTime()), page: String(page), size: '50',
    });
    const { status, text } = await callPackages(deps, connection, `packages?${query.toString()}`, { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
    if (status !== 200) throw new DeliveryPlatformError(`LIST_${String(status)}`);
    const parsed = ListSchema.safeParse(parseJson(text));
    if (!parsed.success) throw new DeliveryPlatformError('LIST_UNREADABLE');
    found.push(...parsed.data.content);
    if (page + 1 >= (parsed.data.totalPages ?? 1)) return { packages: found, isCut: false };
  }
}

/** K6.1 — of the shop we asked for, and of no other. */
export function readTrendyolGoPackage(connection: DeliveryConnection, value: unknown): TrendyolGoPackageBody {
  const order = parseBody(TrendyolGoPackageSchema, value);
  if (String(order.supplierId) !== connection.externalSupplierId || String(order.storeId) !== connection.externalVendorId) {
    throw new DeliveryPlatformError('OTHER_SHOP');
  }
  return order;
}

const StoresSchema = z.object({
  restaurants: z.array(
    // The last two are read only when the shop is closed or opened (Amd10); connecting must not fail over them.
    z.object({ id: z.number().int(), name: z.string().nullish(), supplierId: z.number().int().nullish(), workingStatus: z.unknown(), workingHours: z.unknown() }),
  ),
  totalPages: z.number().int().nullish(),
});
const MAX_STORE_PAGES = 10;
type Store = z.infer<typeof StoresSchema>['restaurants'][number];

/**
 * K6.3, Amd2 item 5 — the shops this key belongs to. Being on this list, read with a key only
 * the seller has, is the proof that the shop is theirs.
 */
export async function fetchTrendyolGoStores(deps: Deps, supplierId: string, credentials: TrendyolGoCredentials): Promise<Array<{ id: string; name: string }>> {
  return (await listStores(deps, supplierId, credentials)).map((r) => ({ id: String(r.id), name: r.name ?? String(r.id) }));
}

const HoursSchema = z.array(z.object({ dayOfWeek: z.string(), openingTime: z.string(), closingTime: z.string() }));

/** Amd10 — is this shop open there now, and should it be? Closed by us, it stays closed until we open it. */
export function createTrendyolGoShops(deps: Deps): LookAtShop {
  return async (connection, now) => {
    const supplierId = connection.externalSupplierId ?? '';
    const shopId = connection.externalVendorId;
    const credentials = openCredentials(deps.config.credentialsKey, connection);
    const store = (await listStores(deps, supplierId, credentials)).find((s) => String(s.id) === shopId);
    if (store === undefined || !/^\d{1,20}$/.test(shopId)) throw new DeliveryPlatformError('SHOP_NOT_LISTED');
    const hours = HoursSchema.safeParse(store.workingHours);
    let isOpenTime: boolean;
    try {
      if (!hours.success) throw new RangeError('working hours');
      isOpenTime = isWorkingTime(hours.data, now);
    } catch {
      throw new DeliveryPlatformError('HOURS_UNREADABLE');
    }
    return {
      state: store.workingStatus === 'OPEN' ? 'open' : store.workingStatus === 'CLOSED' ? 'closed' : 'other',
      isWorkingTime: isOpenTime,
      async change(to) {
        const { status } = await callSupplier(deps, supplierId, credentials, 'store', `stores/${shopId}/status`, {
          timeoutMs: 10_000, maxBytes: 64 * 1024, put: { status: to === 'open' ? 'OPEN' : 'CLOSED' },
        });
        if (status !== 200) throw new DeliveryPlatformError(`HTTP_${String(status)}`);
      },
    };
  };
}

const MenuSchema = z.object({
  products: z.array(z.object({ id: z.number().int().positive(), name: z.string().nullish(), status: z.string().nullish() })),
  sections: z.array(
    z.object({
      name: z.string().nullish(), position: z.number().nullish(), status: z.string().nullish(),
      products: z.array(z.object({ id: z.number().int(), position: z.number().nullish() })),
    }),
  ),
});
const CONFLICT_WAIT_MS = 500;

/** Amd11 — the menu as guests see it there, and one product of it on sale or not. */
export function createTrendyolGoMenu(deps: Deps): MenuOnPlatform {
  const ask = (connection: DeliveryConnection, path: string, o: CallOptions): Promise<PlatformResponse> => {
    if (!/^\d{1,20}$/.test(connection.externalVendorId)) throw new DeliveryPlatformError('SHOP_NOT_LISTED');
    return callSupplier(
      deps, connection.externalSupplierId ?? '', openCredentials(deps.config.credentialsKey, connection), 'product',
      `stores/${connection.externalVendorId}/products${path}`, o,
    );
  };
  return {
    async read(connection) {
      const { status, text } = await ask(connection, '', { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
      if (status !== 200) throw new DeliveryPlatformError(`HTTP_${String(status)}`);
      const parsed = MenuSchema.safeParse(parseJson(text));
      if (!parsed.success) throw new DeliveryPlatformError('ANSWER_UNREADABLE');
      const products = new Map(parsed.data.products.map((p) => [p.id, p]));
      const byPosition = <T extends { position?: number | null | undefined }>(list: readonly T[]): T[] => [...list].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      const item = (p: { id: number; name?: string | null | undefined; status?: string | null | undefined }, section: string | null) =>
        ({ id: String(p.id), name: p.name ?? String(p.id), section, isOnSale: p.status === 'ACTIVE' });
      const listed = byPosition(parsed.data.sections)
        .filter((section) => section.status !== 'PASSIVE')
        .flatMap((section) =>
          byPosition(section.products).flatMap(({ id }) => {
            const product = products.get(id);
            products.delete(id); // in two sections: listed once
            return product === undefined ? [] : [item(product, section.name ?? '')];
          }),
        );
      // The rest is in no section (a choice inside another product), or in one that is closed as a whole.
      return [...listed, ...[...products.values()].map((p) => item(p, null))];
    },
    async change(connection, productId, isOnSale) {
      if (!/^\d{1,20}$/.test(productId)) throw new DeliveryPlatformError('PRODUCT_ID_INVALID');
      const put = (): Promise<PlatformResponse> =>
        ask(connection, `/${productId}/status`, { timeoutMs: 10_000, maxBytes: 64 * 1024, put: { status: isOnSale ? 'ACTIVE' : 'PASSIVE' } });
      let { status } = await put();
      // "Something else is being changed in this shop, try again."
      if (status === 409) {
        await new Promise((resolve) => setTimeout(resolve, CONFLICT_WAIT_MS));
        ({ status } = await put());
      }
      if (status !== 200) throw new DeliveryPlatformError(`HTTP_${String(status)}`);
    },
  };
}

async function listStores(deps: Deps, supplierId: string, credentials: TrendyolGoCredentials): Promise<Store[]> {
  const stores: Store[] = [];
  for (let page = 0; page < MAX_STORE_PAGES; page += 1) {
    const { status, text } = await callSupplier(deps, supplierId, credentials, 'store', `stores?page=${String(page)}&size=50`, {
      timeoutMs: 10_000, maxBytes: 1024 * 1024,
    });
    if (status !== 200) throw new DeliveryPlatformError(`HTTP_${String(status)}`);
    const parsed = StoresSchema.safeParse(parseJson(text));
    if (!parsed.success) throw new DeliveryPlatformError('ANSWER_UNREADABLE');
    for (const r of parsed.data.restaurants) {
      if (r.supplierId !== null && r.supplierId !== undefined && String(r.supplierId) !== supplierId) throw new DeliveryPlatformError('OTHER_SHOP');
      stores.push(r);
    }
    if (page + 1 >= (parsed.data.totalPages ?? 1)) break;
  }
  return stores;
}

/** `UnSupplied` = cancelled by the restaurant, here or on the tablet. */
export const TRENDYOL_GO_CANCELLED: readonly string[] = ['Cancelled', 'UnSupplied'];
/** What the platform calls the steps, in their order ("Paket Modelleri"). */
const STEPS = ['Created', 'Picking', 'Invoiced', 'Shipped', 'Delivered'] as const;
const TARGET: Readonly<Record<StageNews, number>> = { prepared: 2, picked_up: 3, delivered: 4 };

/** A reason we cannot store must not keep a cancelled order alive. */
export function trendyolGoCancelReason(body: TrendyolGoPackageBody): string {
  const reason = body.cancelInfo?.reasonCode ?? 0;
  return `TGO_${String(Number.isSafeInteger(reason) && reason > 0 ? reason : 0)}`;
}

/**
 * Every message starts with a look at the package: the platform repeats nothing and has no
 * "already done", so this is the only way to know whether a lost answer had been a yes.
 */
export function createTrendyolGoClient(deps: Deps): PlatformClient {
  const put = async (order: PlatformOrderWork, path: string, body: object): Promise<PlatformAnswer> =>
    answerForStatus((await call(deps, order.connection, path, { timeoutMs: 10_000, maxBytes: 64 * 1024, put: body })).status);
  const read = (order: PlatformOrderWork): Promise<TrendyolGoPackageBody> => fetchTrendyolGoPackage(deps, order.connection, order.externalId);
  const cancelled = (body: TrendyolGoPackageBody): PlatformAnswer => ({ kind: 'cancelled', reasonCode: trendyolGoCancelReason(body) });
  const pick = (order: PlatformOrderWork): Promise<PlatformAnswer> =>
    put(order, 'picked', { packageId: order.externalId, preparationTime: order.prepMinutes ?? 30 });

  const unsupply = async (order: PlatformOrderWork, body: TrendyolGoPackageBody, phase: 'reject' | 'cancel'): Promise<PlatformAnswer> => {
    const reason = platformReason(order, phase, order.reasonCode);
    if (reason === null) return { kind: 'refused', code: 'REASON_NOT_ALLOWED' };
    // All of them: naming a part would be a partial cancellation.
    const itemIdList = body.lines.flatMap((l) => l.items.filter((i) => i.isCancelled !== true).map((i) => i.packageItemId));
    return put(order, 'unsupplied', { packageId: order.externalId, itemIdList, reasonId: Number(reason) });
  };

  return {
    async accept(order, again) {
      const body = await read(order);
      if (TRENDYOL_GO_CANCELLED.includes(body.packageStatus)) return cancelled(body);
      if (body.packageStatus === 'Created') return pick(order);
      return again && body.packageStatus === 'Picking' ? { kind: 'ok' } : { kind: 'elsewhere' };
    },
    async reject(order) {
      const body = await read(order);
      if (TRENDYOL_GO_CANCELLED.includes(body.packageStatus)) return { kind: 'ok' };
      return body.packageStatus === 'Created' ? unsupply(order, body, 'reject') : { kind: 'elsewhere' };
    },
    async cancel(order) {
      const body = await read(order);
      if (body.packageStatus === 'UnSupplied') return { kind: 'ok' };
      if (body.packageStatus === 'Cancelled') return cancelled(body);
      return ['Created', 'Picking', 'Invoiced'].includes(body.packageStatus)
        ? unsupply(order, body, 'cancel')
        : { kind: 'refused', code: 'TOO_LATE' };
    },
    async advance(order, to) {
      const body = await read(order);
      if (TRENDYOL_GO_CANCELLED.includes(body.packageStatus)) return cancelled(body);
      const at = (STEPS as readonly string[]).indexOf(body.packageStatus);
      if (at < 0) return { kind: 'refused', code: 'STATUS_UNKNOWN' };
      const actualDate = Date.now();
      const steps: ReadonlyArray<() => Promise<PlatformAnswer>> = [
        () => pick(order),
        () => put(order, 'invoiced', { packageId: order.externalId, actualDate }),
        () => put(order, `${order.externalId}/manual-shipped`, { actualDate }),
        () => put(order, `${order.externalId}/manual-delivered`, { actualDate }),
      ];
      for (const step of steps.slice(at, TARGET[to])) {
        const answer = await step();
        if (answer.kind !== 'ok') return answer;
      }
      return { kind: 'ok' };
    },
    async checkCancelled(order) {
      const body = await read(order);
      return TRENDYOL_GO_CANCELLED.includes(body.packageStatus) ? cancelled(body) : { kind: 'ok' };
    },
  };
}
