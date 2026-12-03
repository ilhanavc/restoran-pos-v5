import { afterAll, describe, expect, it } from 'vitest';
import { createKysely, type DB } from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import { LEGAL_DOCUMENTS } from '@restoran-pos/shared-types';
import {
  checkLegalRegister,
  createKyselyLegalRegisterReader,
  startLegalRegisterCheck,
  type LegalRegisterCheckDeps,
  type LegalRegisterRow,
} from './legal-register-check.js';
import { createAppTenantPool } from '../__tests__/helpers/appTenantPool';

/**
 * ADR-057 K3.5 — startup check. Fake reader for the decision table; one
 * DB-backed case proves `app_tenant` (the app pool) can read the register.
 */

const DATABASE_URL = process.env['DATABASE_URL'];
const MISMATCH_ALARM =
  '[legal] SIGNUP_ENABLED=1 ama hukuki metin kütüğü manifestle uyuşmuyor ya da boş — kayıt uçları 404 davranır (ADR-057 K3.5)';
const ERROR_ALARM = '[legal] SIGNUP_ENABLED=1 ama hukuki metin kütüğü okunamadı — kayıt uçları 404 davranır (ADR-057 K3.5)';

const MATCHING_ROWS: LegalRegisterRow[] = [
  { document_kind: 'terms', document_version: LEGAL_DOCUMENTS.terms.version, content_sha256: LEGAL_DOCUMENTS.terms.sha256 },
  {
    document_kind: 'privacy_notice',
    document_version: LEGAL_DOCUMENTS.privacy_notice.version,
    content_sha256: LEGAL_DOCUMENTS.privacy_notice.sha256,
  },
];

function harness(env: Record<string, string | undefined>, read: () => Promise<readonly LegalRegisterRow[]>) {
  const errors: string[] = [];
  const alarms: string[] = [];
  let queries = 0;
  const deps: LegalRegisterCheckDeps = {
    env,
    readCurrentRows: async () => {
      queries += 1;
      return read();
    },
    logger: { error: (msg) => errors.push(msg) },
    captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
  };
  return { deps, errors, alarms, queries: () => queries };
}

describe('checkLegalRegister (ADR-057 K3.5)', () => {
  it('signup closed (SIGNUP_ENABLED unset or not exactly "1") → no query, not_checked, no alarm', async () => {
    for (const value of [undefined, '0', 'true', ' 1']) {
      const h = harness({ SIGNUP_ENABLED: value }, () => Promise.resolve(MATCHING_ROWS));
      expect(await checkLegalRegister(h.deps)).toBe('not_checked');
      expect(h.queries()).toBe(0);
      expect(h.alarms).toEqual([]);
    }
  });

  it('register matches the manifest → current, no alarm', async () => {
    const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve([...MATCHING_ROWS].reverse()));
    expect(await checkLegalRegister(h.deps)).toBe('current');
    expect(h.queries()).toBe(1);
    expect(h.errors).toEqual([]);
    expect(h.alarms).toEqual([]);
  });

  it('empty register → mismatch, logged + Sentry with the fixed text', async () => {
    const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve([]));
    expect(await checkLegalRegister(h.deps)).toBe('mismatch');
    expect(h.errors).toEqual([MISMATCH_ALARM]);
    expect(h.alarms).toEqual([MISMATCH_ALARM]);
  });

  it('different version, different digest, or only one kind → mismatch', async () => {
    const [terms, privacy] = MATCHING_ROWS as [LegalRegisterRow, LegalRegisterRow];
    for (const rows of [
      [{ ...terms, document_version: '2026-01-01' }, privacy],
      [terms, { ...privacy, content_sha256: 'f'.repeat(64) }],
      [terms],
    ]) {
      const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve(rows));
      expect(await checkLegalRegister(h.deps)).toBe('mismatch');
      expect(h.alarms).toEqual([MISMATCH_ALARM]);
    }
  });

  it('swapped kinds, an extra unknown-kind row, or the same kind twice → mismatch', async () => {
    const [terms, privacy] = MATCHING_ROWS as [LegalRegisterRow, LegalRegisterRow];
    for (const rows of [
      [
        { ...terms, document_kind: 'privacy_notice' },
        { ...privacy, document_kind: 'terms' },
      ],
      [terms, privacy, { document_kind: 'marketing', document_version: '2026-12-03', content_sha256: 'a'.repeat(64) }],
      [terms, terms],
    ]) {
      const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve(rows));
      expect(await checkLegalRegister(h.deps), JSON.stringify(rows.map((r) => r.document_kind))).toBe('mismatch');
    }
  });

  it('DB error → error state; log + Sentry carry only the fixed text and the error code, never the message', async () => {
    const dbError = Object.assign(new Error('connection refused 10.0.0.1 password=hunter2'), { code: 'ECONNREFUSED' });
    const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.reject(dbError));
    expect(await checkLegalRegister(h.deps)).toBe('error');
    expect(h.errors).toEqual([`${ERROR_ALARM} (kod ECONNREFUSED)`]);
    expect(h.alarms).toEqual([`${ERROR_ALARM} (kod ECONNREFUSED)`]);
    expect(h.errors.join()).not.toContain('10.0.0.1');

    const noCode = harness({ SIGNUP_ENABLED: '1' }, () => Promise.reject(new Error('x')));
    expect(await checkLegalRegister(noCode.deps)).toBe('error');
    expect(noCode.alarms).toEqual([ERROR_ALARM]);
  });

  it('gate: isLegalRegisterCurrent() is false until the check resolves current', async () => {
    const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve(MATCHING_ROWS));
    const gate = startLegalRegisterCheck(h.deps);
    expect(gate.isLegalRegisterCurrent()).toBe(false);
    expect(await gate.ready).toBe('current');
    expect(gate.isLegalRegisterCurrent()).toBe(true);

    const closed = startLegalRegisterCheck(harness({}, () => Promise.resolve(MATCHING_ROWS)).deps);
    expect(await closed.ready).toBe('not_checked');
    expect(closed.isLegalRegisterCurrent()).toBe(false);
  });

  it('gate stays closed after mismatch and after a DB error (fail-closed)', async () => {
    const mismatch = startLegalRegisterCheck(harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve([])).deps);
    expect(await mismatch.ready).toBe('mismatch');
    expect(mismatch.isLegalRegisterCurrent()).toBe(false);

    const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.reject(new Error('down')));
    const failed = startLegalRegisterCheck(h.deps);
    expect(await failed.ready).toBe('error');
    expect(failed.isLegalRegisterCurrent()).toBe(false);
    expect(h.errors).toEqual([ERROR_ALARM]);
  });

  it('a throwing logger or Sentry hook → ready still resolves (no unhandled rejection), gate closed', async () => {
    for (const broken of ['logger', 'captureError'] as const) {
      const h = harness({ SIGNUP_ENABLED: '1' }, () => Promise.resolve([]));
      const deps: LegalRegisterCheckDeps =
        broken === 'logger'
          ? { ...h.deps, logger: { error: () => { throw new Error('logger down'); } } }
          : { ...h.deps, captureError: () => { throw new Error('sentry down'); } };
      const gate = startLegalRegisterCheck(deps);
      await expect(gate.ready).resolves.toBe('error');
      expect(gate.isLegalRegisterCurrent()).toBe(false);
    }
  });
});

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL.length === 0)(
  'createKyselyLegalRegisterReader under app_tenant (mig 078 SELECT grant)',
  () => {
    const pool = createAppTenantPool(DATABASE_URL ?? '');
    const db: Kysely<DB> = createKysely(pool);
    afterAll(async () => {
      await db.destroy();
    });

    it('reads the register without a permission error; the test DB register is empty → mismatch', async () => {
      const read = createKyselyLegalRegisterReader(db);
      expect(await read()).toEqual([]);
      const h = harness({ SIGNUP_ENABLED: '1' }, read);
      expect(await checkLegalRegister(h.deps)).toBe('mismatch');
    });
  },
);
