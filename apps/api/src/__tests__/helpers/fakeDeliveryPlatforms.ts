import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

/**
 * Both platforms behind one `fetch`, with a memory: an order has a state there, and every
 * message changes it by the rules of their documentation (read 2026-12-28). `fail` lets a
 * test break the line: before the message arrives, or after it did its work.
 */
export const YS_API = 'https://middleware.example.com';
export const YS_HOST = 'middleware.example.com';
export const TGO_API = 'https://stageapi.tgoapis.com/integrator';

export interface FakeOrder { status: string; vendor?: string; prep?: number; acceptanceTime?: string; reason?: string }
export interface Sent { method: string; url: string; body: Record<string, unknown>; authorization: string }
type Failure = 'lost' | 'answer-lost' | number | { status: number; body: object };

const STEPS = ['Created', 'Picking', 'Invoiced', 'Shipped', 'Delivered'];

export class FakeDeliveryPlatforms {
  /** Yemeksepeti: token → received | accepted | cancelled | picked_up. */
  readonly ys = new Map<string, FakeOrder>();
  /** Trendyol Go: package id → the package. */
  readonly tgo = new Map<string, Record<string, unknown> & { packageStatus: string }>();
  /** Trendyol Go: seller → its shops; the key of a seller is `key-<seller>`. */
  readonly stores = new Map<string, Array<{ id: number; name: string; workingStatus?: string; workingHours?: unknown }>>();
  /** Trendyol Go: shop → its menu, in the words of `getRestaurantProducts`. */
  readonly menus = new Map<string, { products: Array<{ id: number; name: string; status: string }>; sections: unknown[] }>();
  /** Yemeksepeti: our id of a shop → what its availability endpoint answers; `null` = 204, not ready. */
  readonly availability = new Map<string, Record<string, unknown> | null>();
  readonly sent: Sent[] = [];
  /** Answered in turn before anything else; matched by a piece of the address. */
  fail: Array<{ at: string; how: Failure }> = [];
  /** Runs while a message is on its way. */
  before: ((url: string) => Promise<void>) | null = null;
  logins = 0;
  tokens = new Set<string>();

  reset(): void {
    this.sent.length = 0;
    this.fail = [];
    this.before = null;
    this.logins = 0;
  }
  /** Messages that change something, without the reading and the sign-in. */
  get news(): Sent[] {
    return this.sent.filter((s) => s.method !== 'GET' && !s.url.endsWith('/v2/login'));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = init?.headers as Record<string, string>;
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = (raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) as Record<string, unknown>;
    this.sent.push({ method: init?.method ?? 'GET', url, body, authorization: headers['authorization'] ?? '' });
    if (init?.redirect !== 'error') throw new Error('a redirect must not be followed');
    const i = this.fail.findIndex((f) => url.includes(f.at));
    const how = i < 0 ? undefined : this.fail.splice(i, 1)[0]!.how;
    // A real line takes time: without it, two messages at once would never overlap here.
    await new Promise((r) => setTimeout(r, 5));
    await this.before?.(url);
    if (how === 'lost') throw new TypeError('fetch failed');
    if (typeof how === 'number') return this.json({}, how);
    if (typeof how === 'object') return this.json(how.body, how.status);
    const answer = url.startsWith(YS_API)
      ? this.yemeksepeti(url, body, headers)
      : url.includes('/store/meal/') ? this.shops(url, headers, body)
      : url.includes('/product/meal/') ? this.menu(url, headers, body) : this.trendyolGo(url, body);
    if (how === 'answer-lost') throw new DOMException('t', 'TimeoutError');
    return answer;
  };

  private json(body: object, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
  }

  private yemeksepeti(url: string, body: Record<string, unknown>, headers: Record<string, string>): Response {
    const path = url.slice(YS_API.length);
    if (path === '/v2/login') {
      if (body['username'] !== 'pos' || body['password'] !== 'pw' || body['grant_type'] !== 'client_credentials') return this.json({ code: 'AUTHORIZATION_ERROR' }, 401);
      this.logins += 1;
      const token = jwt.sign({ n: this.logins, jti: randomUUID() }, 'fake');
      this.tokens = new Set([token]);
      return this.json({ access_token: token, expires_in: 1800, token_type: 'bearer' });
    }
    if (!this.tokens.has((headers['authorization'] ?? '').slice(7))) return this.json({ code: 'POS_ERROR' }, 401);
    if (path.startsWith('/v2/chains/chain-1/orders/ids?')) {
      const query = new URL(url).searchParams;
      const hours = Number(query.get('pastNumberOfHours'));
      if (query.get('status') !== 'cancelled' || !(hours >= 1 && hours <= 24)) return this.json({ code: 'INVALID_REQUEST' }, 400);
      const ids = [...this.ys].filter(([, o]) => o.status === 'cancelled' && o.vendor === query.get('vendorId')).map(([token]) => token);
      return this.json({ orderIdentifiers: ids, count: ids.length });
    }
    const shop = /^\/v2\/chains\/chain-1\/remoteVendors\/([^/]+)\/availability$/.exec(path);
    if (shop !== null) {
      const entry = this.availability.get(shop[1]!);
      if (entry === undefined) return this.json({ code: 'POS_ERROR' }, 404);
      if (entry === null) return new Response(null, { status: 204 });
      if (Object.keys(body).length === 0) return this.json([entry]);
      // Its own rule: only what the reading has offered.
      const wanted = String(body['availabilityState']);
      const isOffered = entry['changeable'] === true && (entry['availabilityStates'] as string[]).includes(wanted)
        && (wanted === 'OPEN' || (entry['closingReasons'] as string[]).includes(String(body['closedReason'])))
        && body['platformKey'] === entry['platformKey'] && body['platformRestaurantId'] === entry['platformRestaurantId'];
      if (!isOffered) return this.json({ code: 'POS_ERROR' }, 400);
      entry['availabilityState'] = wanted;
      return this.json({});
    }
    const report = /^\/v2\/chains\/chain-1\/orders\/(.+)$/.exec(path);
    if (report !== null) {
      const order = this.ys.get(decodeURIComponent(report[1]!));
      if (order === undefined || order.status === 'received') return this.json({ code: 'ORDER_NOT_FOUND' }, 400);
      return this.json({ order: { token: report[1], status: order.status === 'cancelled' ? 'cancelled' : 'accepted' } });
    }
    const order = this.ys.get(path.split('/').at(-1)!);
    if (order === undefined) return this.json({ code: 'ORDER_NOT_FOUND' }, 400);
    if (order.status === 'cancelled') return this.json({ code: 'INVALID_REQUEST', currentState: 'CANCELLED' }, 409);
    const status = body['status'];
    if (status === 'order_accepted') {
      if (order.status !== 'received') return this.json({ code: 'INVALID_REQUEST', currentState: 'RECONCILED_WITH_TRANSPORT' }, 409);
      Object.assign(order, { status: 'accepted', acceptanceTime: body['acceptanceTime'] });
    } else if (status === 'order_rejected') {
      Object.assign(order, { status: 'cancelled', reason: body['reason'] });
    } else if (status === 'order_picked_up') {
      order.status = 'picked_up';
    }
    return this.json({ message: 'Order status successfully changed.' });
  }

  private shops(url: string, headers: Record<string, string>, body: Record<string, unknown>): Response {
    const { pathname, searchParams } = new URL(url);
    const [, seller = '', changed] = /\/suppliers\/(\d+)\/stores(?:\/(\d+)\/status)?$/.exec(pathname) ?? [];
    const key = Buffer.from((headers['authorization'] ?? '').slice(6), 'base64').toString().split(':')[0];
    if (key !== `key-${seller}`) return this.json({}, 401);
    const all = this.stores.get(seller) ?? [];
    if (changed !== undefined) {
      const store = all.find((s) => String(s.id) === changed);
      if (store === undefined || !['OPEN', 'CLOSED'].includes(String(body['status']))) return this.json({}, 400);
      store.workingStatus = String(body['status']);
      return this.json({});
    }
    const [page, size] = [Number(searchParams.get('page')), Number(searchParams.get('size'))];
    return this.json({
      restaurants: all.slice(page * size, (page + 1) * size).map((s) => ({ ...s, supplierId: Number(seller), email: 'gizli@example.com' })),
      totalPages: Math.ceil(all.length / size), totalElements: all.length,
    });
  }

  private menu(url: string, headers: Record<string, string>, body: Record<string, unknown>): Response {
    const [, seller = '', shop = '', changed] = /\/suppliers\/(\d+)\/stores\/(\d+)\/products(?:\/(\d+)\/status)?$/.exec(new URL(url).pathname) ?? [];
    const key = Buffer.from((headers['authorization'] ?? '').slice(6), 'base64').toString().split(':')[0];
    const menu = this.menus.get(shop);
    if (key !== `key-${seller}` || menu === undefined) return this.json({}, 401);
    if (changed === undefined) return this.json({ ingredients: [], modifierGroups: [], ...menu });
    const product = menu.products.find((p) => String(p.id) === changed);
    if (product === undefined || !['ACTIVE', 'PASSIVE'].includes(String(body['status']))) return this.json({}, 400);
    product.status = String(body['status']);
    return this.json({});
  }

  /** The list of changes: by shop and time, at most 50 a page. */
  private changes(url: string): Response {
    const { pathname, searchParams } = new URL(url);
    const seller = /\/suppliers\/(\d+)\/packages$/.exec(pathname)?.[1];
    const from = Number(searchParams.get('packageModificationStartDate'));
    const [page, size] = [Number(searchParams.get('page')), Number(searchParams.get('size'))];
    if (size > 50) return this.json({}, 400);
    const all = [...this.tgo.values()].filter((p) => {
      const changed = Number(p['packageModificationDate'] ?? Date.now());
      return String(p['supplierId']) === seller && (p['misfiled'] === true || String(p['storeId']) === searchParams.get('storeId')) && changed >= from;
    });
    return this.json({ page, size, totalPages: Math.ceil(all.length / size), totalCount: all.length, content: all.slice(page * size, (page + 1) * size) });
  }

  private trendyolGo(url: string, body: Record<string, unknown>): Response {
    if (url.includes('/packages?')) return this.changes(url);
    const tail = url.slice(url.indexOf('/packages/') + 10).split('/');
    const single = tail.length === 2 || !['picked', 'invoiced', 'unsupplied'].includes(tail[0]!);
    const pkg = this.tgo.get(single ? tail[0]! : String(body['packageId']));
    if (pkg === undefined) return this.json({}, 404);
    const action = single ? tail[1] : tail[0];
    if (action === undefined) return this.json(pkg);
    const to = { picked: 1, invoiced: 2, 'manual-shipped': 3, 'manual-delivered': 4 }[action];
    const at = STEPS.indexOf(pkg.packageStatus);
    if (action === 'unsupplied') {
      if (at < 0 || at > 2) return this.json({}, 409);
      const ids = (pkg['lines'] as Array<{ items: Array<{ packageItemId: string }> }>).flatMap((l) => l.items.map((i) => i.packageItemId));
      if (JSON.stringify(body['itemIdList']) !== JSON.stringify(ids)) return this.json({}, 400);
      Object.assign(pkg, { packageStatus: 'UnSupplied', cancelInfo: { reasonCode: body['reasonId'] } });
      return this.json({});
    }
    // Steps cannot be skipped or repeated.
    if (to === undefined || at !== to - 1) return this.json({}, 400);
    pkg.packageStatus = STEPS[to]!;
    return this.json({});
  }
}
