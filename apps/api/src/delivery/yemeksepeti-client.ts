import { z } from 'zod';
import type { PlatformOrderWork } from '@restoran-pos/db';
import { answerForStatus, type PlatformAnswer, type PlatformClient } from './answer.js';
import type { YemeksepetiConfig } from './config.js';
import { DeliveryPlatformError, callPlatform, parseJson, requirePublicHost, type PlatformResponse, type ResolveHost } from './http.js';
import { isAllowedCallback } from './ingest.js';
import { platformReason } from './reasons.js';
import type { LookAtShop } from './shop-guard.js';

/**
 * Yemeksepeti (Delivery Hero "Integration Middleware", documentation read 2026-12-28). One
 * account of ours for every restaurant; the answer to an order goes to the address that
 * came inside the order, so that address is checked again before every request (K6.4).
 */
const LoginSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });
const ReportSchema = z.object({ order: z.object({ status: z.string(), token: z.string().nullish() }) });
const CancelledListSchema = z.object({ orderIdentifiers: z.array(z.string()) });
/** "POS vendor availability status", one entry per platform the shop is on (read 2026-12-30). */
const AvailabilitySchema = z.array(
  z.object({
    availabilityState: z.string(),
    changeable: z.boolean(),
    availabilityStates: z.array(z.string()).nullish(),
    closingReasons: z.array(z.string()).nullish(),
    closingMinutes: z.array(z.number().int().positive()).nullish(),
    platformKey: z.string().nullish(),
    platformRestaurantId: z.string().nullish(),
  }),
);
/** The most fitting one the platform offers for this shop. */
const CLOSING_REASONS = ['UNREACHABLE', 'TECHNICAL_PROBLEM', 'OTHER'] as const;
const ConflictSchema = z.object({ currentState: z.string().nullish() });

/**
 * K6.1 — the address comes from the webhook, so it could name ANOTHER order: the platform
 * would say yes to that one, and we would cook this one. Every documented address holds the
 * token of its order (`/v2/order/status/{orderToken}`).
 */
const namesOrder = (url: string, externalId: string): boolean => {
  try {
    return new URL(url).pathname.split('/').some((part) => decodeURIComponent(part) === externalId);
  } catch {
    return false;
  }
};

/** "Should be retried every ~10 seconds for the next 5 minutes": the order is not ready there yet. */
const NOT_READY: readonly string[] = ['ASSIGNED_TO_TRANSPORT', 'WAITING_FOR_ACKNOWLEDGEMENT'];
const LIMITS = { timeoutMs: 10_000, maxBytes: 64 * 1024 };
/** The platform wants a time in the future; two minutes leave room for a slow request. */
const MIN_LEAD_MS = 2 * 60_000;

export function acceptanceTime(order: Pick<PlatformOrderWork, 'requestedFor' | 'decidedAt' | 'prepMinutes'>, now = Date.now()): string {
  const ready = (order.decidedAt?.getTime() ?? now) + (order.prepMinutes ?? 30) * 60_000;
  return new Date(Math.max(order.requestedFor?.getTime() ?? 0, ready, now + MIN_LEAD_MS)).toISOString();
}

export interface YemeksepetiClient extends PlatformClient {
  /** K7 — the numbers of the cancelled orders of one shop, from the last 24 hours. */
  listCancelled(remoteId: string): Promise<string[]>;
  /** Amd10 — is this shop open there now? */
  lookAtShop: LookAtShop;
}

export function createYemeksepetiClient(deps: { config: YemeksepetiConfig; fetch: typeof fetch; resolveHost: ResolveHost }): YemeksepetiClient {
  const { config } = deps;
  let session: { token: string; until: number } | null = null;
  /** Many messages can find the token gone at once; a second sign-in might end the first one. */
  let signingIn: Promise<string> | null = null;

  const request = async (url: string, init: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<PlatformResponse> => {
    if (!isAllowedCallback(url, config.callbackHosts)) throw new DeliveryPlatformError('ADDRESS_NOT_ALLOWED');
    await requirePublicHost(url, deps.resolveHost);
    return callPlatform({ fetch: deps.fetch, url, ...LIMITS, ...init });
  };

  const login = (): Promise<string> => {
    if (session !== null && session.until > Date.now()) return Promise.resolve(session.token);
    signingIn ??= signIn().finally(() => {
      signingIn = null;
    });
    return signingIn;
  };

  const signIn = async (): Promise<string> => {
    const { status, text } = await request(`${config.apiUrl}/v2/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ username: config.username, password: config.password, grant_type: 'client_credentials' }).toString(),
    });
    if (status !== 200) throw new DeliveryPlatformError(`LOGIN_${String(status)}`);
    const parsed = LoginSchema.safeParse(parseJson(text));
    if (!parsed.success) throw new DeliveryPlatformError('LOGIN_UNREADABLE');
    // A minute early: it must not run out on the way.
    session = { token: parsed.data.access_token, until: Date.now() + (parsed.data.expires_in - 60) * 1000 };
    return session.token;
  };

  /** Once more with a fresh token: the old one may have been withdrawn. */
  const signed = async (method: 'GET' | 'POST' | 'PUT', url: string, body?: object): Promise<PlatformResponse> => {
    for (let attempt = 0; ; attempt += 1) {
      const token = await login();
      const response = await request(url, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status !== 401 || attempt > 0) return response;
      if (session?.token === token) session = null;
    }
  };

  /** The order report knows accepted and cancelled orders only; `null` = neither (yet). */
  const report = async (order: PlatformOrderWork): Promise<'accepted' | 'cancelled' | null> => {
    const url = `${config.apiUrl}/v2/chains/${encodeURIComponent(config.chainCode)}/orders/${encodeURIComponent(order.externalId)}`;
    const { status, text } = await signed('GET', url);
    if (status === 400 || status === 404) return null;
    if (status !== 200) throw new DeliveryPlatformError(`REPORT_${String(status)}`);
    const parsed = ReportSchema.safeParse(parseJson(text));
    if (!parsed.success) throw new DeliveryPlatformError('REPORT_UNREADABLE');
    const found = parsed.data.order;
    if (found.token !== null && found.token !== undefined && found.token !== order.externalId) throw new DeliveryPlatformError('REPORT_OTHER_ORDER');
    return found.status === 'accepted' || found.status === 'cancelled' ? found.status : null;
  };

  const cancelled: PlatformAnswer = { kind: 'cancelled', reasonCode: 'YS_CANCELLED' };

  /** `wanted`: what the report says if this message had arrived before. */
  const tell = async (order: PlatformOrderWork, address: string, body: object | undefined, wanted: 'accepted' | 'cancelled'): Promise<PlatformAnswer> => {
    const url = order.callbackUrls[address];
    if (url === undefined) return { kind: 'refused', code: 'NO_ADDRESS' };
    if (!namesOrder(url, order.externalId)) return { kind: 'refused', code: 'ADDRESS_OF_ANOTHER_ORDER' };
    const { status, text } = await signed('POST', url, body);
    if (status !== 409) return answerForStatus(status);
    let state: string | null = null;
    try {
      state = ConflictSchema.parse(JSON.parse(text)).currentState ?? null;
    } catch {
      // No state in the answer: the report below decides.
    }
    if (state !== null && NOT_READY.includes(state)) return { kind: 'retry', code: 'NOT_READY' };
    const known = state === 'CANCELLED' ? 'cancelled' : await report(order);
    if (known === wanted) return { kind: 'ok' };
    return known === 'cancelled' ? cancelled : { kind: 'retry', code: 'CONFLICT' };
  };

  const refuse = (order: PlatformOrderWork, phase: 'reject' | 'cancel'): Promise<PlatformAnswer> => {
    const reason = platformReason(order, phase, order.reasonCode);
    return reason === null
      ? Promise.resolve({ kind: 'refused', code: 'REASON_NOT_ALLOWED' })
      : tell(order, 'rejected', { status: 'order_rejected', reason }, 'cancelled');
  };

  /**
   * Amd10. Only what the platform itself offers may be sent back to it: whether the shop can be
   * changed at all, to which states, and for which reasons.
   */
  const lookAtShop: LookAtShop = async (connection) => {
    const url = `${config.apiUrl}/v2/chains/${encodeURIComponent(config.chainCode)}/remoteVendors/${encodeURIComponent(connection.connectionId)}/availability`;
    const { status, text } = await signed('GET', url);
    // 204: "acknowledged, but the result is not yet available" → the next look asks again.
    if (status !== 200) throw new DeliveryPlatformError(status === 204 ? 'NOT_READY' : `AVAILABILITY_${String(status)}`);
    const parsed = AvailabilitySchema.safeParse(parseJson(text));
    if (!parsed.success) throw new DeliveryPlatformError('AVAILABILITY_UNREADABLE');
    const shop = parsed.data.length === 1 ? parsed.data[0] : parsed.data.find((s) => s.platformRestaurantId === connection.externalVendorId);
    if (shop === undefined) throw new DeliveryPlatformError('SHOP_NOT_LISTED');
    const { platformKey, platformRestaurantId } = shop;
    const states = shop.availabilityStates ?? [];
    const state = shop.availabilityState === 'OPEN' ? 'open' : shop.availabilityState.startsWith('CLOSED') ? 'closed' : 'other';

    /** Until we open it, as with the other platform; if only a time is offered, the longest one. */
    const closing = (): object => {
      const offered = shop.closingReasons ?? [];
      const closedReason = CLOSING_REASONS.find((r) => offered.includes(r));
      if (closedReason === undefined) throw new DeliveryPlatformError('REASON_NOT_ALLOWED');
      if (states.includes('CLOSED')) return { availabilityState: 'CLOSED', closedReason };
      const minutes = shop.closingMinutes ?? [];
      if (!states.includes('CLOSED_UNTIL') || minutes.length === 0) throw new DeliveryPlatformError('NOT_CHANGEABLE');
      return { availabilityState: 'CLOSED_UNTIL', closedReason, closingMinutes: Math.max(...minutes) };
    };
    return {
      state,
      // It sends no hours. A closed shop it does not offer to open is shut by its own hours.
      isWorkingTime: state !== 'closed' || !shop.changeable || states.includes('OPEN'),
      async change(to) {
        if (!shop.changeable || !platformKey || !platformRestaurantId) throw new DeliveryPlatformError('NOT_CHANGEABLE');
        const body = { platformKey, platformRestaurantId, ...(to === 'open' ? { availabilityState: 'OPEN' } : closing()) };
        const answer = await signed('PUT', url, body);
        if (answer.status !== 200) throw new DeliveryPlatformError(`AVAILABILITY_${String(answer.status)}`);
      },
    };
  };

  return {
    lookAtShop,
    accept: (order) =>
      tell(order, 'accepted', { status: 'order_accepted', acceptanceTime: acceptanceTime(order), remoteOrderId: order.id }, 'accepted'),
    reject: (order) => refuse(order, 'reject'),
    cancel: (order) => refuse(order, 'cancel'),
    advance: async (order, to) => {
      const address = to === 'picked_up' ? 'pickedUp' : to === 'prepared' ? 'prepared' : undefined;
      // "If the URL is not present, you should skip it."
      if (address === undefined || order.callbackUrls[address] === undefined) return { kind: 'ok' };
      return tell(order, address, to === 'picked_up' ? { status: 'order_picked_up' } : undefined, 'accepted');
    },
    checkCancelled: async (order) => ((await report(order)) === 'cancelled' ? cancelled : { kind: 'ok' }),
    async listCancelled(remoteId) {
      const query = new URLSearchParams({ status: 'cancelled', pastNumberOfHours: '24', vendorId: remoteId });
      const { status, text } = await signed('GET', `${config.apiUrl}/v2/chains/${encodeURIComponent(config.chainCode)}/orders/ids?${query.toString()}`);
      if (status !== 200) throw new DeliveryPlatformError(`LIST_${String(status)}`);
      const parsed = CancelledListSchema.safeParse(parseJson(text));
      if (!parsed.success) throw new DeliveryPlatformError('LIST_UNREADABLE');
      return parsed.data.orderIdentifiers;
    },
  };
}
