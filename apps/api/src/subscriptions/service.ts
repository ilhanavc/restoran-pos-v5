/**
 * ADR-053 K5.1 — the ONE module that changes a tenant's subscription row by
 * hand (everything except the sweep's lock, which is `lock_subscription()`).
 * Callers: the ops script (`scripts/subscription.ts`, K6), `bootstrap-prod.ts`
 * (K6.4) and later the S1 sign-up / S6 platform screen.
 *
 * Every function runs inside the CALLER's transaction, takes the row with
 * `FOR UPDATE` (serialises against the sweep and a second operator) and writes
 * its `subscription.*` audit row in the same transaction.
 *
 * Rules enforced HERE, not only in the script (K6.1: the S6 screen will call
 * these too):
 *   - no lock-unlock-lock swing: a result whose period is already over is
 *     refused (the next sweep would lock it straight back);
 *   - the live restaurant (`TENANT_ID`) can never leave `complimentary` (K6.3,
 *     no force flag);
 *   - amounts are integer kuruş, references ≤ 64 chars and never IBAN-shaped,
 *     operator is a handle, complimentary reason is an enum code (K6.2, K7).
 */
import { sql, type Transaction } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  endOfLocalDate,
  endOfLocalDayPeriod,
  trialEndsAt,
} from '@restoran-pos/shared-domain';
import { SubscriptionStatusSchema, type SubscriptionStatus } from '@restoran-pos/shared-types';
import { writeAudit } from '../audit/writeAudit.js';
import { tenantIdKey } from './cache.js';

/** Operator-facing refusal: nothing was written (the caller rolls back). */
export class SubscriptionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubscriptionRefusedError';
  }
}

/**
 * Who made the change (K6.1): `ops_script`, `bootstrap`; `signup` = ADR-055 K3.4
 * (the trial row is written inside the DB function `signup_complete()`, mig 079).
 */
export type SubscriptionVia = 'ops_script' | 'bootstrap' | 'signup';

export interface ChangeContext {
  /** Fixed operator handle (K7: never a person's full name). */
  operator: string;
  via: SubscriptionVia;
  /** `TENANT_ID` of the live restaurant (K6.3 barrier). */
  liveTenantId: string;
  now: Date;
}

export const COMPLIMENTARY_REASON_CODES = ['reference_customer', 'demo', 'goodwill', 'other'] as const;
export type ComplimentaryReasonCode = (typeof COMPLIMENTARY_REASON_CODES)[number];

export const MAX_EXTEND_DAYS = 30;
export const MAX_REFERENCE_LENGTH = 64;
/**
 * A paid period may end at most this many days ahead (security review
 * 2026-11-30): a typo like 2072 for 2027 must not give decades for free.
 */
export const MAX_PAID_AHEAD_DAYS = 400;
/** Upper bound for one recorded payment (≈ 1 M TL) — catches a lira/kuruş mix-up. */
export const MAX_AMOUNT_CENTS = 100_000_000;

// ── input validation (pure) ────────────────────────────────────────────────

const OPERATOR_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/** K7 — a lowercase handle (`ilhan`, `ops-1`), not free text. */
export function assertOperatorHandle(operator: string): void {
  if (!OPERATOR_RE.test(operator)) {
    throw new SubscriptionRefusedError(
      '--operator bir kısa ad olmalı (küçük harf/rakam/-/_ , 2-32 karakter, harfle başlar); kişi adı-soyadı yazılmaz.',
    );
  }
}

/** Turkish IBAN shape (ADR-053 K6.2 names it): refused even without a valid checksum. */
const TR_IBAN_RE = /TR\d{24}/i;

/** ISO 13616 check: the rearranged number mod 97 must be 1. */
function ibanChecksumOk(candidate: string): boolean {
  const rearranged = (candidate.slice(4) + candidate.slice(0, 4)).toUpperCase();
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/**
 * Does the separator-free reference CONTAIN an IBAN? Any window that starts
 * with 2 letters + 2 digits, is 15–34 alphanumerics long and passes the
 * mod-97 check. A shape-only rule refused ordinary receipt numbers like
 * `EFT-20261201-4471` ("FT20…"); the checksum keeps real IBANs out without that.
 */
function containsIban(compact: string): boolean {
  if (TR_IBAN_RE.test(compact)) return true;
  const upper = compact.toUpperCase();
  for (let start = 0; start + 15 <= upper.length; start += 1) {
    if (!/^[A-Z]{2}\d{2}/.test(upper.slice(start, start + 4))) continue;
    for (let len = 15; len <= 34 && start + len <= upper.length; len += 1) {
      const window = upper.slice(start, start + len);
      if (/^[A-Z0-9]+$/.test(window) && ibanChecksumOk(window)) return true;
    }
  }
  return false;
}
/**
 * ASCII only, NO spaces (security review 2026-11-30): a receipt/transaction
 * number, not prose — blocks "Ahmet Yılmaz havale" and full-width digits.
 */
const REFERENCE_RE = /^[A-Za-z0-9._\/#:-]+$/;
/** Separators stripped before the IBAN check, so `TR33-0006-…` cannot slip through. */
const REFERENCE_SEPARATORS_RE = /[._\/#:-]/g;

/** K6.2 — receipt reference: ≤ 64 chars, plain characters, never an IBAN. */
export function assertReference(reference: string): void {
  const trimmed = reference.trim();
  if (trimmed === '' || trimmed.length > MAX_REFERENCE_LENGTH || !REFERENCE_RE.test(trimmed)) {
    throw new SubscriptionRefusedError(
      `--reference zorunlu; en çok ${MAX_REFERENCE_LENGTH} karakter, yalnız İngilizce harf/rakam ve . _ / # : - işaretleri (boşluk yok; ör. EFT-20261201-4471).`,
    );
  }
  if (containsIban(trimmed.replace(REFERENCE_SEPARATORS_RE, ''))) {
    throw new SubscriptionRefusedError(
      '--reference IBAN gibi görünüyor — IBAN/ad gibi kişisel veri yazılmaz, yalnız dekont/işlem numarası (ADR-053 K6.2).',
    );
  }
}

/** K6.2 — integer kuruş, positive, below a sanity cap. */
export function assertAmountCents(amountCents: number): void {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
    throw new SubscriptionRefusedError(
      `--amount-cents pozitif bir tam sayı (kuruş) olmalı, en çok ${MAX_AMOUNT_CENTS}; ondalık yazılmaz (ör. 1.500,00 TL → 150000).`,
    );
  }
}

export function assertExtendDays(days: number): void {
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXTEND_DAYS) {
    throw new SubscriptionRefusedError(`--days 1 ile ${MAX_EXTEND_DAYS} arasında bir tam sayı olmalı.`);
  }
}

export function assertReasonCode(code: string): asserts code is ComplimentaryReasonCode {
  if (!(COMPLIMENTARY_REASON_CODES as readonly string[]).includes(code)) {
    throw new SubscriptionRefusedError(`--reason şunlardan biri olmalı: ${COMPLIMENTARY_REASON_CODES.join(' | ')}.`);
  }
}

// ── row access ─────────────────────────────────────────────────────────────

export interface SubscriptionRow {
  status: SubscriptionStatus;
  trialEndsAt: Date | null;
  paidUntil: Date | null;
  lockedAt: Date | null;
  lockReason: string | null;
}

interface LockedRow {
  row: SubscriptionRow | null;
  timeZone: string;
}

async function loadForUpdate(trx: Transaction<DB>, tenantId: string): Promise<LockedRow> {
  const settings = await trx
    .selectFrom('tenant_settings')
    .select(['timezone'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const raw = await trx
    .selectFrom('tenant_subscriptions')
    .select(['status', 'trial_ends_at', 'paid_until', 'locked_at', 'lock_reason'])
    .where('tenant_id', '=', tenantId)
    .forUpdate()
    .executeTakeFirst();
  // After the lock (ADR-065 K3.5): while this waited for the row, the business may have
  // been closed. An answer read before the lock would bring it back to life.
  const tenant = await trx
    .selectFrom('tenants')
    .select(['id'])
    .where('id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (tenant === undefined) {
    throw new SubscriptionRefusedError('Bu kimlikle (silinmemiş) bir işletme yok.');
  }
  const timeZone = settings?.timezone ?? 'Europe/Istanbul';
  if (raw === undefined) return { row: null, timeZone };
  return {
    row: {
      status: SubscriptionStatusSchema.parse(raw.status),
      trialEndsAt: raw.trial_ends_at,
      paidUntil: raw.paid_until,
      lockedAt: raw.locked_at,
      lockReason: raw.lock_reason,
    },
    timeZone,
  };
}

function requireRow(locked: LockedRow): SubscriptionRow {
  if (locked.row === null) {
    throw new SubscriptionRefusedError(
      'İşletmenin abonelik satırı yok — önce set-complimentary ile oluşturun (kapı bu işletmeyi şu an kilitleyemez).',
    );
  }
  return locked.row;
}

function isLive(tenantId: string, ctx: ChangeContext): boolean {
  return tenantIdKey(tenantId) === tenantIdKey(ctx.liveTenantId);
}

/** K6.3 — the live restaurant never leaves `complimentary`; no override exists. */
function assertNotLiveTenant(tenantId: string, ctx: ChangeContext): void {
  if (isLive(tenantId, ctx)) {
    throw new SubscriptionRefusedError(
      'Hedef canlı işletme (TENANT_ID) — complimentary dışına çıkarılamaz, hiçbir şey yazılmadı (ADR-053 K6.3).',
    );
  }
}

/** K6.1 — a resulting period that is already over would be re-locked by the next sweep. */
function assertFuture(end: Date, ctx: ChangeContext, what: string): void {
  if (end.getTime() <= ctx.now.getTime()) {
    throw new SubscriptionRefusedError(
      `${what} (${end.toISOString()}) geçmişte kalıyor — bir sonraki süpürme yeniden kilitlerdi; hiçbir şey yazılmadı (ADR-053 K6.1).`,
    );
  }
}

function assertNotTooFar(end: Date, ctx: ChangeContext): void {
  if (end.getTime() > ctx.now.getTime() + MAX_PAID_AHEAD_DAYS * 86_400_000) {
    throw new SubscriptionRefusedError(
      `--until en çok ${MAX_PAID_AHEAD_DAYS} gün ileri olabilir (${end.toISOString()} verildi) — yıl yanlış yazılmış olabilir; hiçbir şey yazılmadı.`,
    );
  }
}

function iso(d: Date | null): string | null {
  return d === null ? null : d.toISOString();
}

// ── transitions ────────────────────────────────────────────────────────────

export interface CreateResult {
  created: boolean;
  status: SubscriptionStatus;
}

/**
 * K5.2 / K6.4 — a new tenant starts a 15-day trial. Existing row → untouched
 * (`created: false`; bootstrap is idempotent).
 */
export async function createTrial(
  trx: Transaction<DB>,
  tenantId: string,
  ctx: ChangeContext,
): Promise<CreateResult> {
  assertOperatorHandle(ctx.operator);
  const locked = await loadForUpdate(trx, tenantId);
  if (locked.row !== null) return { created: false, status: locked.row.status };
  assertNotLiveTenant(tenantId, ctx);
  const ends = trialEndsAt(ctx.now, locked.timeZone);
  await trx
    .insertInto('tenant_subscriptions')
    .values({ tenant_id: tenantId, status: 'trial', trial_ends_at: ends })
    .execute();
  await writeAudit(trx, {
    tenantId,
    eventType: 'subscription.created',
    entityType: 'tenant_subscription',
    entityId: tenantId,
    rawPayload: { status: 'trial', trial_ends_at: ends.toISOString(), via: ctx.via, operator: ctx.operator },
  });
  return { created: true, status: 'trial' };
}

/**
 * K6.1 `set-complimentary` — free internal account (reference customer, demo).
 * Creates the row if missing (`subscription.created`), otherwise switches it
 * (`subscription.complimentary_set`). Allowed for the live tenant: it only ever
 * moves it TO complimentary.
 */
export async function setComplimentary(
  trx: Transaction<DB>,
  tenantId: string,
  reasonCode: string,
  ctx: ChangeContext,
): Promise<CreateResult> {
  assertOperatorHandle(ctx.operator);
  assertReasonCode(reasonCode);
  const locked = await loadForUpdate(trx, tenantId);
  if (locked.row === null) {
    await trx.insertInto('tenant_subscriptions').values({ tenant_id: tenantId, status: 'complimentary' }).execute();
    await writeAudit(trx, {
      tenantId,
      eventType: 'subscription.created',
      entityType: 'tenant_subscription',
      entityId: tenantId,
      rawPayload: { status: 'complimentary', trial_ends_at: null, via: ctx.via, operator: ctx.operator },
    });
    return { created: true, status: 'complimentary' };
  }
  if (locked.row.status === 'complimentary') {
    throw new SubscriptionRefusedError('İşletme zaten complimentary — hiçbir şey yazılmadı.');
  }
  await trx
    .updateTable('tenant_subscriptions')
    .set({ status: 'complimentary', trial_ends_at: null, paid_until: null, locked_at: null, lock_reason: null })
    .where('tenant_id', '=', tenantId)
    .execute();
  await writeAudit(trx, {
    tenantId,
    eventType: 'subscription.complimentary_set',
    entityType: 'tenant_subscription',
    entityId: tenantId,
    rawPayload: { status_before: locked.row.status, reason_code: reasonCode, via: ctx.via, operator: ctx.operator },
  });
  return { created: false, status: 'complimentary' };
}

export interface ExtendTrialResult {
  before: Date | null;
  after: Date;
  unlocked: boolean;
}

/**
 * K6.1 `extend-trial --days N` (1-30). From a running trial: the end moves N
 * local days later; from an expired / `trial_expired`-locked one: N local days
 * starting today, and the lock is lifted. A paid lock is refused (→ record-payment).
 */
export async function extendTrial(
  trx: Transaction<DB>,
  tenantId: string,
  days: number,
  ctx: ChangeContext,
): Promise<ExtendTrialResult> {
  assertOperatorHandle(ctx.operator);
  assertExtendDays(days);
  assertNotLiveTenant(tenantId, ctx);
  const locked = await loadForUpdate(trx, tenantId);
  const row = requireRow(locked);
  const fromTrialLock = row.status === 'locked' && row.lockReason === 'trial_expired';
  if (row.status !== 'trial' && !fromTrialLock) {
    throw new SubscriptionRefusedError(
      `Deneme yalnız 'trial' ya da deneme bitince kilitlenmiş işletmede uzatılır (şu an: ${row.status}${row.lockReason !== null ? `/${row.lockReason}` : ''}).`,
    );
  }
  const before = row.trialEndsAt;
  const base = before !== null && before.getTime() > ctx.now.getTime() ? before : ctx.now;
  const after = endOfLocalDayPeriod(base, days, locked.timeZone);
  assertFuture(after, ctx, 'Yeni deneme bitişi');
  await trx
    .updateTable('tenant_subscriptions')
    .set({ status: 'trial', trial_ends_at: after, locked_at: null, lock_reason: null })
    .where('tenant_id', '=', tenantId)
    .execute();
  await writeAudit(trx, {
    tenantId,
    eventType: 'subscription.trial_extended',
    entityType: 'tenant_subscription',
    entityId: tenantId,
    rawPayload: { before: iso(before), after: after.toISOString(), days, via: ctx.via, operator: ctx.operator },
  });
  return { before, after, unlocked: fromTrialLock };
}

export interface RecordPaymentInput {
  /** Last covered local day, `YYYY-MM-DD`. */
  until: string;
  amountCents: number;
  method: 'transfer';
  reference: string;
}

export interface RecordPaymentResult {
  statusBefore: SubscriptionStatus;
  paidUntilBefore: Date | null;
  paidUntilAfter: Date;
}

/**
 * K6.1 `record-payment` — "havale/EFT alındı" (K9-AS5). Sets `active` with
 * `paid_until` = end of `until` (tenant zone); a `locked` row is unlocked in
 * the same step. A period that would end in the past, or shorten an active
 * period, is refused.
 */
export async function recordPayment(
  trx: Transaction<DB>,
  tenantId: string,
  input: RecordPaymentInput,
  ctx: ChangeContext,
): Promise<RecordPaymentResult> {
  assertOperatorHandle(ctx.operator);
  assertAmountCents(input.amountCents);
  assertReference(input.reference);
  if (input.method !== 'transfer') {
    throw new SubscriptionRefusedError("--method şimdilik yalnız 'transfer' (havale/EFT).");
  }
  assertNotLiveTenant(tenantId, ctx);
  const locked = await loadForUpdate(trx, tenantId);
  const row = requireRow(locked);
  let after: Date;
  try {
    after = endOfLocalDate(input.until, locked.timeZone);
  } catch {
    throw new SubscriptionRefusedError('--until YYYY-MM-DD biçiminde geçerli bir tarih olmalı.');
  }
  assertFuture(after, ctx, 'Ödenen dönemin bitişi');
  assertNotTooFar(after, ctx);
  if (row.status === 'active' && row.paidUntil !== null && after.getTime() <= row.paidUntil.getTime()) {
    throw new SubscriptionRefusedError(
      `Yeni dönem sonu mevcut dönem sonundan (${row.paidUntil.toISOString()}) sonra olmalı — dönem kısaltılamaz.`,
    );
  }
  // Audit N-76 — one bank receipt pays for one period of one business. The ops
  // role sees every tenant's audit rows.
  // The advisory lock makes the check atomic across tenants too (two commands at once).
  const reference = input.reference.trim();
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payment-reference:${reference.toUpperCase()}`}, 0))`.execute(trx);
  const used = await trx
    .selectFrom('audit_logs')
    .select(['tenant_id', 'created_at'])
    .where('event_type', '=', 'subscription.payment_recorded')
    .where(sql<string>`upper(payload->>'reference')`, '=', reference.toUpperCase())
    .executeTakeFirst();
  if (used !== undefined) {
    throw new SubscriptionRefusedError(
      `Bu dekont/işlem numarası ${used.created_at.toISOString().slice(0, 10)} tarihinde kaydedilmiş (işletme ${String(used.tenant_id)}) — aynı ödeme iki kez yazılmaz.`,
    );
  }
  await trx
    .updateTable('tenant_subscriptions')
    .set({ status: 'active', paid_until: after, locked_at: null, lock_reason: null })
    .where('tenant_id', '=', tenantId)
    .execute();
  await writeAudit(trx, {
    tenantId,
    eventType: 'subscription.payment_recorded',
    entityType: 'tenant_subscription',
    entityId: tenantId,
    rawPayload: {
      amount_cents: input.amountCents,
      method: input.method,
      reference,
      paid_until_before: iso(row.paidUntil),
      paid_until_after: after.toISOString(),
      via: ctx.via,
      operator: ctx.operator,
    },
  });
  return { statusBefore: row.status, paidUntilBefore: row.paidUntil, paidUntilAfter: after };
}

export type UnlockInput = { to: 'trial'; days: number } | { to: 'active'; until: string };

export interface UnlockResult {
  to: 'trial' | 'active';
  trialEndsAt: Date | null;
  paidUntil: Date | null;
}

/**
 * K6.1 `unlock --to trial --days N | --to active --until YYYY-MM-DD` — lifts a
 * lock without recording a payment (goodwill / correction). Only from `locked`;
 * the resulting period must end in the future.
 */
export async function unlock(
  trx: Transaction<DB>,
  tenantId: string,
  input: UnlockInput,
  ctx: ChangeContext,
): Promise<UnlockResult> {
  assertOperatorHandle(ctx.operator);
  assertNotLiveTenant(tenantId, ctx);
  const locked = await loadForUpdate(trx, tenantId);
  const row = requireRow(locked);
  if (row.status !== 'locked') {
    throw new SubscriptionRefusedError(`İşletme kilitli değil (şu an: ${row.status}) — hiçbir şey yazılmadı.`);
  }
  let trialEnds: Date | null = null;
  let paidUntil: Date | null = null;
  if (input.to === 'trial') {
    assertExtendDays(input.days);
    trialEnds = endOfLocalDayPeriod(ctx.now, input.days, locked.timeZone);
    assertFuture(trialEnds, ctx, 'Yeni deneme bitişi');
  } else {
    try {
      paidUntil = endOfLocalDate(input.until, locked.timeZone);
    } catch {
      throw new SubscriptionRefusedError('--until YYYY-MM-DD biçiminde geçerli bir tarih olmalı.');
    }
    assertFuture(paidUntil, ctx, 'Dönem sonu');
    assertNotTooFar(paidUntil, ctx);
  }
  await trx
    .updateTable('tenant_subscriptions')
    .set(
      input.to === 'trial'
        ? { status: 'trial', trial_ends_at: trialEnds, locked_at: null, lock_reason: null }
        : { status: 'active', paid_until: paidUntil, locked_at: null, lock_reason: null },
    )
    .where('tenant_id', '=', tenantId)
    .execute();
  await writeAudit(trx, {
    tenantId,
    eventType: 'subscription.unlocked',
    entityType: 'tenant_subscription',
    entityId: tenantId,
    rawPayload: {
      to: input.to,
      trial_ends_at: iso(trialEnds),
      paid_until: iso(paidUntil),
      via: ctx.via,
      operator: ctx.operator,
    },
  });
  return { to: input.to, trialEndsAt: trialEnds, paidUntil };
}

export interface SubscriptionStatusView {
  tenantId: string;
  slug: string;
  timeZone: string;
  row: SubscriptionRow | null;
  liveTenant: boolean;
}

/** K6.1 `status` — read-only (still in a transaction; the caller rolls back). */
export async function readSubscription(
  trx: Transaction<DB>,
  tenantId: string,
  liveTenantId: string,
): Promise<SubscriptionStatusView> {
  const tenant = await trx
    .selectFrom('tenants')
    .select(['slug'])
    .where('id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (tenant === undefined) throw new SubscriptionRefusedError('Bu kimlikle (silinmemiş) bir işletme yok.');
  const settings = await trx
    .selectFrom('tenant_settings')
    .select(['timezone'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  const raw = await trx
    .selectFrom('tenant_subscriptions')
    .select(['status', 'trial_ends_at', 'paid_until', 'locked_at', 'lock_reason'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return {
    tenantId,
    slug: tenant.slug,
    timeZone: settings?.timezone ?? 'Europe/Istanbul',
    row:
      raw === undefined
        ? null
        : {
            status: SubscriptionStatusSchema.parse(raw.status),
            trialEndsAt: raw.trial_ends_at,
            paidUntil: raw.paid_until,
            lockedAt: raw.locked_at,
            lockReason: raw.lock_reason,
          },
    liveTenant: tenantIdKey(tenantId) === tenantIdKey(liveTenantId),
  };
}
