/**
 * ADR-065 PR-4 — `/platform/tenants*` over HTTP through the whole app, the database
 * as the REAL role `app_platform`. ADR test headings "Liste", "İşlem" and, for these
 * routes, "Kimlik ayrımı". The rules: `subscription-service-paths.test.ts`; what the
 * database refuses by itself: `platform-schema.test.ts`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { endOfLocalDate, subscriptionDaysLeft } from '@restoran-pos/shared-domain';
import { PlatformReferenceUseSchema, type PlatformTenant } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { AUTH_MESSAGE_KEYS } from '../errors.js';
import { logger } from '../logger.js';
import { daysLeftOf, lastDayOf } from '../platform/last-day.js';
import { REFUSAL_STATUS } from '../routes/platform-subscriptions.js';
import { sha256Hex } from '../signup/digests.js';
import { createAppPlatformPool } from './helpers/appPlatformPool';
import { createAppTenantPool } from './helpers/appTenantPool';

const DB_URL = process.env['DATABASE_URL'];
const HOST = 'yonetim.example.test';
const ORIGIN = `https://${HOST}`;
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const ISTANBUL = 'Europe/Istanbul';
const DAY = 86_400_000;

/** Istanbul calendar date `days` from today. */
const dateIn = (days: number): string => new Date(Date.now() + days * DAY).toLocaleDateString('en-CA', { timeZone: ISTANBUL });
/** End of that day, as every writer stores it. */
const endOf = (days: number, zone = ISTANBUL): Date => endOfLocalDate(dateIn(days), zone);
const receipt = (): string => `EFT-${randomUUID().slice(0, 13)}`;

describe('last day and days left without the zone (K5)', () => {
  it.each(['Europe/Istanbul', 'UTC', 'Asia/Kolkata', 'Asia/Kathmandu', 'America/New_York', 'America/Sao_Paulo', 'Pacific/Auckland', 'Asia/Tokyo'])(
    '%s: the same answer as the restaurant banner, all around the clock',
    (zone) => {
      // January: no clock change in any of these zones up to the end.
      for (const date of ['2027-01-15', '2027-01-31', '2027-02-01']) {
        const trialEndsAt = endOfLocalDate(date, zone);
        expect(lastDayOf(trialEndsAt)).toBe(date);
        const state = { status: 'trial', trialEndsAt, paidUntil: null } as const;
        for (let hour = 0; hour <= 24 * 32; hour += 1) {
          const now = new Date(Date.UTC(2027, 0, 1, hour, 20));
          expect(daysLeftOf(state, now)).toBe(subscriptionDaysLeft(state, now, zone));
        }
      }
    },
  );

  it('no end → null; an end that is no midnight falls back to Istanbul', () => {
    expect(lastDayOf(null)).toBeNull();
    expect(lastDayOf(new Date('2027-01-31T10:07:13.123Z'))).toBe('2027-01-31');
    expect(daysLeftOf({ status: 'locked', trialEndsAt: endOf(3), paidUntil: null }, new Date())).toBeNull();
  });
});

interface SubFixture {
  status: 'trial' | 'active' | 'locked' | 'complimentary';
  trialEndsAt?: Date;
  paidUntil?: Date;
  lockReason?: string;
}
const TRIAL: SubFixture = { status: 'trial', trialEndsAt: endOf(4) };
const ACTIVE: SubFixture = { status: 'active', paidUntil: endOf(10) };
const LOCKED: SubFixture = { status: 'locked', trialEndsAt: endOf(-2), lockReason: 'trial_expired' };

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-065 PR-4 — /platform/tenants', () => {
  let pool: Pool;
  let platformPool: Pool;
  let appPool: Pool;
  let app: Express;
  const LIVE = randomUUID();
  const tenantIds: string[] = [];
  const operatorId = randomUUID();
  const handle = `op-${operatorId.slice(0, 8)}`;
  const token = randomBytes(32).toString('base64url');
  const cookie = `__Host-platform_session=${token}`;
  const alarms: string[] = [];
  const logged: string[] = [];

  function makeApp(platformDb: Kysely<DB>): Express {
    return buildApp({
      pool,
      db: createKysely(appPool),
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: LIVE,
      webOrigin: 'https://example.test',
      platform: {
        runtime: { origin: ORIGIN, host: HOST, totpKey: randomBytes(32), db: platformDb, isOpen: () => true },
        limits: { perMinute: 100_000 },
        captureError: (err) => alarms.push(err.message),
      },
    });
  }

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 5 });
    platformPool = createAppPlatformPool(DB_URL ?? '');
    appPool = createAppTenantPool(DB_URL ?? '');
    app = makeApp(createKysely(platformPool));
    await pool.query(
      'INSERT INTO platform_operators (id, handle, email, password_hash, totp_secret_enc) VALUES ($1, $2, $3, $4, $5)',
      [operatorId, handle, `${handle}@example.com`, `$2b$12$${'a'.repeat(53)}`, 'x'.repeat(32)],
    );
    await pool.query("INSERT INTO platform_sessions (token_hash, operator_id, expires_at) VALUES ($1, $2, now() + interval '8 hours')", [
      sha256Hex(token),
      operatorId,
    ]);
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) =>
        void logged.push(JSON.stringify(args, (_k, v: unknown) => (v instanceof Error ? { text: String(v) } : v))),
      );
    }
  });
  beforeEach(() => {
    alarms.length = 0;
    logged.length = 0;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await pool.query('DELETE FROM platform_events WHERE operator_id = $1', [operatorId]);
    await pool.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]);
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenantIds]);
    for (const p of [platformPool, appPool, pool]) await p.end();
  });

  // ── fixtures and requests ────────────────────────────────────────────────

  async function makeTenant(sub: SubFixture, id: string = randomUUID()): Promise<string> {
    tenantIds.push(id);
    await pool.query(
      `WITH t AS (INSERT INTO tenants (id, name, slug) VALUES ($1, $6, $7))
       INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason)
       VALUES ($1, $2, $3, $4, CASE WHEN $2 = 'locked' THEN now() END, $5)`,
      [id, sub.status, sub.trialEndsAt ?? null, sub.paidUntil ?? null, sub.lockReason ?? null, `Lokanta ${id.slice(0, 8)}`, `psu-${id.slice(0, 8)}`],
    );
    return id;
  }
  const closeTenant = (id: string): Promise<unknown> => pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [id]);
  const subRow = async (id: string): Promise<unknown> =>
    (await pool.query('SELECT status, trial_ends_at, paid_until, locked_at, updated_at FROM tenant_subscriptions WHERE tenant_id = $1', [id])).rows[0];
  const writes = async (id: string): Promise<number> =>
    (await pool.query("SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND event_type LIKE 'subscription.%'", [id])).rowCount ?? -1;

  const headers = { Host: HOST, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
  const get = (path: string, auth: string | undefined = cookie, target = app): request.Test => {
    const r = request(target).get(`/platform/tenants${path}`).set(headers);
    return auth === undefined || auth === '' ? r : r.set('Cookie', auth);
  };
  const post = (path: string, body: object, auth: string = cookie, target = app): request.Test => {
    const r = request(target).post(`/platform/tenants${path}`).set(headers);
    return (auth === '' ? r : r.set('Cookie', auth)).send(body);
  };
  const lineOf = async (id: string): Promise<PlatformTenant | undefined> =>
    ((await get('')).body as { tenants: PlatformTenant[] }).tenants.find((t) => t.id === id);
  const errorOf = (res: request.Response): { code?: string; details?: unknown } =>
    (res.body as { error?: { code?: string; details?: unknown } }).error ?? {};

  type Kind = 'payments' | 'trial-extension' | 'unlock';
  const FIELDS: Record<Kind, () => object> = {
    payments: () => ({ amountCents: 150_000, reference: receipt(), until: dateIn(31) }),
    'trial-extension': () => ({ days: 7 }),
    unlock: () => ({ to: 'trial', days: 3 }),
  };
  /** A complete body with the version the screen shows now. */
  const bodyFor = async (id: string, kind: Kind, over: object = {}): Promise<object> => ({
    requestId: randomUUID(),
    version: (await lineOf(id))?.version ?? '1',
    ...FIELDS[kind](),
    ...over,
  });

  // ── Liste ────────────────────────────────────────────────────────────────

  describe('list and history (K5)', () => {
    it('exactly the agreed keys, days in the zone of the business; a closed business is absent', async () => {
      const [trial, active, locked, internal, closed] = [
        await makeTenant(TRIAL), await makeTenant(ACTIVE), await makeTenant(LOCKED), await makeTenant({ status: 'complimentary' }), await makeTenant(TRIAL),
      ];
      await closeTenant(closed);
      const res = await get('');
      expect(res.status).toBe(200);
      expect(Object.keys(res.body as object)).toEqual(['tenants']);
      const { tenants } = res.body as { tenants: PlatformTenant[] };
      const keys = ['createdAt', 'daysLeft', 'id', 'lockReason', 'lockedAt', 'name', 'paidLastDay', 'slug', 'status', 'trialLastDay', 'version'];
      for (const t of tenants) expect(Object.keys(t).sort()).toEqual(keys);
      const line = (id: string): PlatformTenant | undefined => tenants.find((t) => t.id === id);
      expect(line(trial)).toMatchObject({
        name: `Lokanta ${trial.slice(0, 8)}`, slug: `psu-${trial.slice(0, 8)}`, status: 'trial',
        trialLastDay: dateIn(4), paidLastDay: null, daysLeft: 5, lockedAt: null, lockReason: null,
      });
      expect(line(active)).toMatchObject({ status: 'active', paidLastDay: dateIn(10), daysLeft: 11 });
      expect(line(locked)).toMatchObject({ status: 'locked', trialLastDay: dateIn(-2), daysLeft: null, lockedAt: expect.any(String), lockReason: 'trial_expired' });
      expect(line(internal)).toMatchObject({ status: 'complimentary', trialLastDay: null, paidLastDay: null, daysLeft: null });
      expect(line(closed)).toBeUndefined();
    });

    it('history: chosen fields, newest first, no business data; enough for the three warnings of K6.1', async () => {
      const id = await makeTenant(TRIAL);
      const reference = receipt();
      const add = (type: string, payload: object, daysAgo: number): Promise<unknown> =>
        pool.query(
          'INSERT INTO audit_logs (id, tenant_id, event_type, payload, created_at) VALUES ($1, $2, $3, $4, now() - make_interval(days => $5))',
          [randomUUID(), id, type, JSON.stringify(payload), daysAgo],
        );
      await add('subscription.locked', { reason: 'trial_expired', open_order_count: 4711 }, 40);
      await add('subscription.payment_recorded', { amount_cents: 120_000, reference: 'EFT-OLD', operator: 'ops-1', via: 'ops_script' }, 19);
      await add('order.created', {}, 1);
      expect((await post(`/${id}/payments`, await bodyFor(id, 'payments', { reference }))).status).toBe(200);
      const res = await get(`/${id}/history`);
      expect(res.status).toBe(200);
      const line = (eventType: string, amountCents: number | null, ref: string | null, performedBy: string | null): object => ({
        createdAt: expect.any(String), eventType, amountCents, reference: ref, performedBy,
      });
      expect(res.body).toEqual({
        events: [
          line('subscription.payment_recorded', 150_000, reference, handle),
          line('subscription.payment_recorded', 120_000, 'EFT-OLD', 'ops-1'),
          line('subscription.locked', null, null, null),
        ],
      });
      expect(res.text).not.toContain('4711');
      await closeTenant(id);
      expect((await get(`/${id}/history`)).body).toEqual({ events: [] });
    });
  });

  // ── Kimlik ayrımı ────────────────────────────────────────────────────────

  describe('without a platform session', () => {
    it('401 on every route, and nothing that tells whether the business exists', async () => {
      const id = await makeTenant(LOCKED);
      const before = await subRow(id);
      const jwt = signAccessToken({ sub: randomUUID(), tenant_id: id, role: 'admin' }, ACCESS_SECRET);
      const stranger = `__Host-platform_session=${randomBytes(32).toString('base64url')}`;
      const version = (await lineOf(id))?.version;
      const answers: request.Response[] = [];
      for (const auth of ['', stranger, `refresh_token=${jwt}; platform_session=${token}`]) {
        for (const target of [id, randomUUID(), 'no-uuid']) {
          answers.push(await get(`/${target}/history`, auth).set('Authorization', `Bearer ${jwt}`));
          for (const kind of ['payments', 'trial-extension', 'unlock'] as const) {
            const body = { requestId: randomUUID(), version, ...FIELDS[kind]() };
            answers.push(await post(`/${target}/${kind}`, body, auth).set('Authorization', `Bearer ${jwt}`));
          }
        }
        answers.push(await get('', auth).set('Authorization', `Bearer ${jwt}`));
      }
      expect(new Set(answers.map((r) => r.status))).toEqual(new Set([401]));
      expect(new Set(answers.map((r) => r.text)).size).toBe(1);
      expect(await subRow(id)).toEqual(before);
    });
  });

  // ── İşlem ────────────────────────────────────────────────────────────────

  describe('changes (K6)', () => {
    it.each<[string, SubFixture, Kind, object, string, object]>([
      ['payment', TRIAL, 'payments', {}, dateIn(31), { status: 'active', paidLastDay: dateIn(31), daysLeft: 32 }],
      ['payment lifts a lock', LOCKED, 'payments', {}, dateIn(31), { status: 'active', lockedAt: null }],
      ['trial extension', TRIAL, 'trial-extension', {}, dateIn(11), { status: 'trial', trialLastDay: dateIn(11), daysLeft: 12 }],
      ['unlock to trial', LOCKED, 'unlock', {}, dateIn(2), { status: 'trial', trialLastDay: dateIn(2), lockReason: null }],
      ['unlock to active', LOCKED, 'unlock', { to: 'active', days: undefined, until: dateIn(9) }, dateIn(9), { status: 'active', paidLastDay: dateIn(9) }],
    ])('%s → the last day it gave and the line as it is now', async (_name, sub, kind, over, lastDay, line) => {
      const id = await makeTenant(sub);
      const res = await post(`/${id}/${kind}`, await bodyFor(id, kind, over));
      expect(res.status).toBe(200);
      expect(Object.keys(res.body as object).sort()).toEqual(['lastDay', 'tenant']);
      expect(res.body).toMatchObject({ lastDay, tenant: { id, ...line } });
      expect((res.body as { tenant: unknown }).tenant).toEqual(await lineOf(id));
      expect(await writes(id)).toBe(1);
    });

    const refusals: ReadonlyArray<[string, SubFixture, Kind, object, number, string]> = [
      ['internal account, payment', { status: 'complimentary' }, 'payments', {}, 409, 'PLATFORM_COMPLIMENTARY'],
      ['internal account, extension', { status: 'complimentary' }, 'trial-extension', {}, 409, 'PLATFORM_ACTION_NOT_ALLOWED'],
      ['stale version', TRIAL, 'payments', { version: '1' }, 409, 'PLATFORM_STATE_CHANGED'],
      ['unlock of an open account', ACTIVE, 'unlock', {}, 409, 'PLATFORM_ACTION_NOT_ALLOWED'],
      ['paid period shortened', ACTIVE, 'payments', { until: dateIn(5) }, 409, 'PLATFORM_PERIOD_SHORTENED'],
      ['payment ending before the trial', TRIAL, 'payments', { until: dateIn(2) }, 409, 'PLATFORM_TRIAL_SHORTENED'],
      ['past date', LOCKED, 'payments', { until: dateIn(-1) }, 400, 'PLATFORM_PERIOD_IN_PAST'],
      ['date too far', TRIAL, 'payments', { until: dateIn(402) }, 400, 'PLATFORM_PERIOD_TOO_FAR'],
      ['impossible date', TRIAL, 'payments', { until: '2027-02-30' }, 400, 'PLATFORM_INVALID_DATE'],
      ['amount zero', TRIAL, 'payments', { amountCents: 0 }, 400, 'PLATFORM_INVALID_AMOUNT'],
      ['fraction of a kuruş', TRIAL, 'payments', { amountCents: 1500.5 }, 400, 'VALIDATION_ERROR'],
      ['amount as text', TRIAL, 'payments', { amountCents: '150000' }, 400, 'VALIDATION_ERROR'],
      ['IBAN', TRIAL, 'payments', { reference: `TR${'3'.repeat(24)}` }, 400, 'PLATFORM_REFERENCE_IS_IBAN'],
      ['free text as receipt', TRIAL, 'payments', { reference: 'Ahmet Bey' }, 400, 'PLATFORM_INVALID_REFERENCE'],
      ['31 days', TRIAL, 'trial-extension', { days: 31 }, 400, 'PLATFORM_INVALID_DAYS'],
      ['a field nobody asked for', TRIAL, 'trial-extension', { operator: 'x' }, 400, 'VALIDATION_ERROR'],
    ];
    it.each(refusals)('%s → refused with its code, nothing written, no message text', async (_name, sub, kind, over, status, code) => {
      const id = await makeTenant(sub);
      const before = await subRow(id);
      const res = await post(`/${id}/${kind}`, await bodyFor(id, kind, over));
      expect(res.status).toBe(status);
      // The whole body: a code and its key. No text of ours, none of the script's flags.
      expect(res.body).toEqual({ error: { code, message_key: AUTH_MESSAGE_KEYS[code] } });
      expect(await subRow(id)).toEqual(before);
      expect(await writes(id)).toBe(0);
    });

    it('the live restaurant, a closed and an unknown business are refused', async () => {
      await makeTenant({ status: 'complimentary' }, LIVE);
      const closed = await makeTenant(TRIAL);
      const body = await bodyFor(closed, 'payments');
      await closeTenant(closed);
      expect(errorOf(await post(`/${LIVE}/payments`, await bodyFor(LIVE, 'payments'))).code).toBe('PLATFORM_LIVE_TENANT');
      for (const id of [closed, randomUUID()]) {
        const res = await post(`/${id}/payments`, body);
        expect([res.status, errorOf(res).code]).toEqual([404, 'PLATFORM_TENANT_NOT_FOUND']);
      }
      expect((await post('/no-uuid/payments', body)).status).toBe(400);
    });

    it('the same request again → the first answer, one write; also after another change and after the closure', async () => {
      const id = await makeTenant(TRIAL);
      const body = await bodyFor(id, 'trial-extension');
      const first = await post(`/${id}/trial-extension`, body);
      expect((await post(`/${id}/trial-extension`, body)).body).toEqual(first.body);
      expect(await writes(id)).toBe(1);

      // The row moves on: the first answer keeps ITS day, the line shows today's truth.
      expect((await post(`/${id}/trial-extension`, await bodyFor(id, 'trial-extension'))).status).toBe(200);
      const later = await post(`/${id}/trial-extension`, body);
      expect(later.body).toMatchObject({ lastDay: dateIn(11), tenant: { trialLastDay: dateIn(18) } });
      await closeTenant(id);
      expect((await post(`/${id}/trial-extension`, body)).body).toEqual({ lastDay: dateIn(11), tenant: null });
      expect(await writes(id)).toBe(2);
    });

    it('the same request twice at once → one write, equal answers; other content → REQUEST_MISMATCH', async () => {
      const id = await makeTenant(TRIAL);
      const body = await bodyFor(id, 'payments');
      const [a, b] = await Promise.all([post(`/${id}/payments`, body), post(`/${id}/payments`, body)]);
      expect([a?.status, b?.status]).toEqual([200, 200]);
      expect(b?.body).toEqual(a?.body);
      expect(await writes(id)).toBe(1);
      const other = await post(`/${id}/payments`, { ...body, amountCents: 1 });
      expect([other.status, errorOf(other).code]).toEqual([409, 'PLATFORM_REQUEST_MISMATCH']);
    });

    it('one receipt for two businesses at once → one passes; the other is told where and when', async () => {
      const ids = [await makeTenant(TRIAL), await makeTenant(TRIAL)];
      const reference = receipt();
      const bodies = await Promise.all(ids.map((id) => bodyFor(id, 'payments', { reference })));
      const answers = await Promise.all(ids.map((id, i) => post(`/${id}/payments`, bodies[i] ?? {})));
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = ids[answers.findIndex((r) => r.status === 200)] ?? '';
      const loser = answers.find((r) => r.status === 409);
      if (loser === undefined) throw new Error('nobody lost');
      const error = errorOf(loser);
      expect(error.code).toBe('PLATFORM_REFERENCE_USED');
      expect(PlatformReferenceUseSchema.parse(error.details)).toEqual({
        business: { name: `Lokanta ${winner.slice(0, 8)}`, slug: `psu-${winner.slice(0, 8)}` },
        recordedAt: expect.any(String),
      });
      expect(loser.text).not.toContain(winner);

      // That business is gone → said with a null, the day stays.
      await closeTenant(winner);
      const third = await makeTenant(TRIAL);
      const res = await post(`/${third}/payments`, await bodyFor(third, 'payments', { reference }));
      expect(errorOf(res).details).toEqual({ business: null, recordedAt: expect.any(String) });
    });

    it('22023 / 25000 from the database → 500 with an alarm, no detail; another failure → 500 without it', async () => {
      const id = await makeTenant(TRIAL);
      const body = await bodyFor(id, 'payments');
      const own = createAppPlatformPool(DB_URL ?? '');
      const db = createKysely(own);
      // Makes `platform_subscription_lock` fail as the functions themselves would.
      const failing = async (sqlState: string): Promise<request.Response> => {
        await pool.query(`CREATE FUNCTION public.nc_fail() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'Failing row contains (gizli)' USING ERRCODE = '${sqlState}'; END $$`);
        try {
          await pool.query(`CREATE TRIGGER nc_fail BEFORE UPDATE ON tenant_subscriptions FOR EACH ROW
                              WHEN (OLD.tenant_id = '${id}') EXECUTE FUNCTION public.nc_fail()`);
          return await post(`/${id}/payments`, body, cookie, makeApp(db));
        } finally {
          await pool.query('DROP FUNCTION public.nc_fail() CASCADE');
        }
      };
      for (const [sqlState, expected] of [['22023', 1], ['25000', 1], ['40P01', 0]] as const) {
        alarms.length = 0;
        const res = await failing(sqlState);
        expect(res.status, sqlState).toBe(500);
        expect(errorOf(res)).toEqual({ code: 'INTERNAL_ERROR', message_key: 'error.internal' });
        expect(alarms, sqlState).toHaveLength(expected);
        expect([...alarms, ...logged].join('\n')).not.toContain('gizli');
      }
      await db.destroy();
      expect(await writes(id)).toBe(0);
    });

    it('every refusal code that can leave the server is registered', () => {
      for (const code of Object.keys(REFUSAL_STATUS)) expect(AUTH_MESSAGE_KEYS, code).toHaveProperty(`PLATFORM_${code}`);
    });
  });
});
