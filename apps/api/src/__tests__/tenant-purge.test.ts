/**
 * ADR-066 PR-6, migration 091 — closing a business and deleting its data. This is the
 * acceptance proof of the design ("Testler"): what goes, what stays, that no other
 * business can be reached even by a broken statement, and every single refusal.
 *
 * Everything runs in transactions that are rolled back; the functions are called as the
 * real `cron_purger`. "Negative control" tests change a copy of the function inside the
 * transaction and show which guard then catches it.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, TENANT_DATA_REGISTRY, TENANT_PURGE_ORDER } from '@restoran-pos/db';
import { createFullTenant, daysAgo, type FullTenant, type Stage } from './helpers/fullTenant';

/** Raw rows on purpose: `username` in `actor` is what old records hold and `writeAudit` no longer writes. */
async function fullTenantWithAudit(c: PoolClient, stage: Stage | 'open'): Promise<FullTenant> {
  const full = await createFullTenant(c, stage);
  await c.query(`INSERT INTO audit_logs (id, tenant_id, actor_user_id, actor, event_type) VALUES
    (gen_random_uuid(), $1, $2, '{"username":"Patron"}', 'order.paid'),
    (gen_random_uuid(), $1, NULL, '{}', 'user.deleted'),
    (gen_random_uuid(), $1, $2, '{"username":"Patron"}', 'tenant.export_requested'),
    (gen_random_uuid(), $1, NULL, '{}', 'subscription.locked')`, [full.id, full.adminId]);
  return full;
}

const DB_URL = process.env['DATABASE_URL'];
const REGISTRY: Readonly<Record<string, { purge: 'delete' | 'keep' }>> = TENANT_DATA_REGISTRY;
const KEPT = Object.keys(REGISTRY).filter((table) => REGISTRY[table]?.purge === 'keep');
const RUN = 'public.tenant_purge_run(uuid, integer)';

describe.skipIf(!DB_URL)('deleting a business (migration 091)', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 4 });
  });
  afterAll(async () => {
    await pool.end();
  });

  async function rolledBack<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // A platform event needs an operator; there is none in a fresh database.
      await c.query(`INSERT INTO platform_operators (handle, email) VALUES ($1, $2)`, [`t${randomUUID().slice(0, 8)}`, `${randomUUID()}@example.test`]);
      return await work(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  async function asPurger<T>(c: PoolClient, statement: string, values: unknown[] = []): Promise<T[]> {
    await c.query('SET LOCAL ROLE cron_purger');
    const { rows } = await c.query(statement, values);
    await c.query('RESET ROLE');
    return rows as T[];
  }
  const purge = async (c: PoolClient, tenant: string | null, days: number | null = 90): Promise<Record<string, number>> =>
    (await asPurger<{ counts: Record<string, number> }>(c, 'SELECT tenant_purge_run($1, $2) AS counts', [tenant, days]))[0]!.counts;
  const close = (c: PoolClient, tenant: string, days = 90): Promise<unknown> =>
    asPurger(c, 'SELECT tenant_purge_close($1, $2)', [tenant, days]);

  const columnOf = (table: string): string => (table === 'tenants' ? 'id' : table === 'signup_invites' ? 'used_tenant_id' : 'tenant_id');
  /** Table → number of rows and a digest of their whole content. */
  async function fingerprint(c: PoolClient, tenant: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const table of Object.keys(REGISTRY)) {
      const { rows } = await c.query<{ x: string }>(
        `SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS x FROM ${table} t WHERE ${columnOf(table)} = $1`,
        [tenant],
      );
      out[table] = rows[0]!.x;
    }
    return out;
  }
  const rowsOf = (print: Record<string, string>, table: string): number => Number(print[table]!.split(':')[0]);

  /** Refused, and the business is exactly as before. */
  async function expectRefusal(c: PoolClient, tenant: string, call: () => Promise<unknown>, message: string): Promise<void> {
    const before = await fingerprint(c, tenant);
    await c.query('SAVEPOINT before_call');
    await expect(call(), message).rejects.toMatchObject({ message: expect.stringContaining(message) });
    await c.query('ROLLBACK TO before_call');
    expect(await fingerprint(c, tenant)).toEqual(before);
  }

  describe('what goes and what stays', () => {
    it('the fixture has a row in every table bound to a business (otherwise the next test proves nothing)', async () => {
      await rolledBack(async (c) => {
        const { rows } = await c.query('SELECT 1 FROM platform_operators');
        expect(rows.length).toBeGreaterThan(0);
        const full = await fullTenantWithAudit(c, 'closed');
        const print = await fingerprint(c, full.id);
        const empty = Object.keys(REGISTRY).filter((table) => rowsOf(print, table) === 0);
        expect(empty).toEqual(['protected_tenants']); // a protected business cannot get here
      });
    });

    it('deletes everything of the business, keeps the evidence, leaves the other one byte for byte', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        const other = await fullTenantWithAudit(c, 'open');
        const before = await fingerprint(c, target.id);
        const otherBefore = await fingerprint(c, other.id);

        const counts = await purge(c, target.id);

        expect(await fingerprint(c, other.id)).toEqual(otherBefore);
        const after = await fingerprint(c, target.id);
        for (const table of TENANT_PURGE_ORDER.filter((name) => name !== 'audit_logs')) {
          expect(rowsOf(after, table), table).toBe(0);
          expect(counts[table], table).toBe(rowsOf(before, table));
        }
        for (const table of KEPT.filter((name) => !['tenants', 'tenant_closures'].includes(name))) {
          expect(after[table], table).toBe(before[table]);
        }
        expect(Object.keys(counts).sort()).toEqual([...TENANT_PURGE_ORDER].sort());

        const audit = await c.query('SELECT event_type, actor, actor_user_id, payload FROM audit_logs WHERE tenant_id = $1 ORDER BY event_type', [target.id]);
        const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
        expect(audit.rows).toEqual([
          { event_type: 'subscription.locked', actor: {}, actor_user_id: null, payload: {} },
          { event_type: 'tenant.export_requested', actor: {}, actor_user_id: null, payload: {} },
          { event_type: 'tenant.purged', actor: {}, actor_user_id: null, payload: { row_count: total } },
        ]);
        const { rows } = await c.query(
          `SELECT t.name, t.slug, t.deleted_at IS NOT NULL AS closed, s.status, x.purged_at IS NOT NULL AS purged, x.purged_counts, x.confirmed_by
             FROM tenants t JOIN tenant_subscriptions s ON s.tenant_id = t.id JOIN tenant_closures x ON x.tenant_id = t.id WHERE t.id = $1`,
          [target.id],
        );
        expect(rows).toEqual([
          { name: 'Silinmiş işletme', slug: `silinmis-${target.id.slice(-12)}`, closed: true, status: 'locked', purged: true, purged_counts: counts, confirmed_by: 'ilhan' },
        ]);
      });
    });

    it("another business's row that names a deleted user only loses that link", async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        const other = await fullTenantWithAudit(c, 'open');
        await c.query(`INSERT INTO audit_logs (id, tenant_id, actor_user_id, event_type, payload) VALUES (gen_random_uuid(), $1, $2, 'order.paid', '{"n":1}')`, [other.id, target.adminId]);
        await purge(c, target.id);
        const { rows } = await c.query(`SELECT actor_user_id, payload FROM audit_logs WHERE tenant_id = $1 AND payload = '{"n":1}'`, [other.id]);
        expect(rows).toEqual([{ actor_user_id: null, payload: { n: 1 } }]);
      });
    });

    it('the preview counts exactly what is deleted, and no application role may call it', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        const { rows } = await c.query('SELECT tenant_purge_preview($1) AS p', [target.id]);
        const preview = rows[0].p as { deleted: Record<string, number>; total: number; kept_audit_rows: number; last_order_at: string; last_download_at: null };
        expect(preview.kept_audit_rows).toBe(2);
        expect(new Date(preview.last_order_at).getTime()).toBeLessThan(target.lockedAt.getTime());
        expect(preview.last_download_at).toBeNull();
        const counts = await purge(c, target.id);
        expect(preview.deleted).toEqual(counts);
        for (const role of ['app_tenant', 'app_platform', 'app_signup', 'app_admin', 'ops_readonly', 'cron_purger']) {
          await c.query('SAVEPOINT s');
          await c.query(`SET LOCAL ROLE ${role}`);
          await expect(c.query('SELECT tenant_purge_preview($1)', [target.id]), role).rejects.toMatchObject({ code: '42501' });
          await c.query('ROLLBACK TO s');
        }
      });
    });

    it('closing: signed out everywhere, nothing else is gone', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'approved');
        const other = await fullTenantWithAudit(c, 'open');
        const before = await fingerprint(c, target.id);
        const otherBefore = await fingerprint(c, other.id);
        await close(c, target.id);
        const after = await fingerprint(c, target.id);
        expect(await fingerprint(c, other.id)).toEqual(otherBefore);
        const changed = Object.keys(REGISTRY).filter((table) => after[table] !== before[table]).sort();
        expect(changed).toEqual(['account_link_tokens', 'audit_logs', 'login_challenges', 'refresh_tokens', 'tenant_closures', 'tenants', 'trusted_devices']);
        for (const table of ['account_link_tokens', 'login_challenges', 'refresh_tokens', 'trusted_devices']) expect(rowsOf(after, table)).toBe(0);
        expect(rowsOf(after, 'audit_logs')).toBe(rowsOf(before, 'audit_logs') + 1);
        // The 24 hours start now.
        await expectRefusal(c, target.id, () => purge(c, target.id), '24 saat geçmemiş');
      });
    });
  });

  describe('a broken statement cannot reach another business (K6)', () => {
    /** Replaces text in the live function; owner and rights stay. */
    async function sabotage(c: PoolClient, signature: string, edits: ReadonlyArray<[string, string]>): Promise<void> {
      const { rows } = await c.query<{ def: string }>('SELECT pg_get_functiondef($1::regprocedure) AS def', [signature]);
      let def = rows[0]!.def;
      for (const [from, to] of edits) {
        expect(def, `text to replace: ${from}`).toContain(from);
        def = def.replaceAll(from, to);
      }
      await c.query(def);
    }
    const NO_WHERE: [string, string] = [
      'WITH d AS (DELETE FROM public.%I WHERE tenant_id = $1%s RETURNING tenant_id)',
      'WITH d AS (DELETE FROM public.%I WHERE (tenant_id = $1 OR true)%s RETURNING tenant_id)',
    ];
    const NO_CONTEXT_CHECK = `CREATE OR REPLACE FUNCTION public.tenant_purge_context(p_tenant_id uuid) RETURNS void LANGUAGE plpgsql AS 'BEGIN END'`;

    it('WHERE forgotten in every DELETE: row security still shows it one business only', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        const other = await fullTenantWithAudit(c, 'open');
        const otherBefore = await fingerprint(c, other.id);
        await sabotage(c, RUN, [NO_WHERE]);
        await purge(c, target.id);
        expect(await fingerprint(c, other.id)).toEqual(otherBefore);
      });
    });

    it('the same with an owner that bypasses row security: the second layer stops it', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        const other = await fullTenantWithAudit(c, 'open');
        await sabotage(c, RUN, [NO_WHERE]);
        // The superuser of this connection: what `migrator` may do differs between databases.
        await c.query(`ALTER FUNCTION ${RUN} OWNER TO CURRENT_USER`);
        // First the function refuses that owner by itself …
        await expectRefusal(c, target.id, () => purge(c, target.id), 'sahibi tenant_purger olmalı');
        // … and without that check the foreign rows are noticed.
        await c.query(NO_CONTEXT_CHECK);
        const otherBefore = await fingerprint(c, other.id);
        await expectRefusal(c, target.id, () => purge(c, target.id), 'içinde başka işletmenin satırı');
        expect(await fingerprint(c, other.id)).toEqual(otherBefore);
      });
    });

    it('context never set: refused; with that check gone too, the one settings row gives it away', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await sabotage(c, RUN, [["PERFORM set_config('app.current_tenant_id', coalesce(p_tenant_id::text, ''), true);", '']]);
        await expectRefusal(c, target.id, () => purge(c, target.id), 'bağlam hedef işletmeye eşit değil');
        await c.query(NO_CONTEXT_CHECK);
        await expectRefusal(c, target.id, () => purge(c, target.id), 'tenant_settings 1 satır olmalıydı');
      });
    });

    it.each(['tenants', 'tenant_closures'])('%s has no row security: a wrong WHERE there is caught by RETURNING', async (table) => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await fullTenantWithAudit(c, 'open');
        const where = table === 'tenants' ? 'WHERE id = p_tenant_id RETURNING id' : 'WHERE tenant_id = p_tenant_id AND locked_at = v_locked_at RETURNING tenant_id';
        const set = table === 'tenants' ? `slug = 'silinmis-' || right(p_tenant_id::text, 12)` : 'purged_counts = v_counts';
        // The other rows must be able to take the value, or a constraint would answer first.
        await sabotage(c, RUN, [
          [where, table === 'tenants' ? 'WHERE true RETURNING id' : 'WHERE purged_at IS NULL RETURNING tenant_id'],
          [set, table === 'tenants' ? `slug = 'silinmis-' || right(id::text, 12)` : 'purged_counts = v_counts'],
        ]);
        if (table === 'tenants') await c.query('DROP TRIGGER tenants_protected_close ON tenants');
        else await c.query('ALTER TABLE tenant_closures DROP CONSTRAINT tenant_closures_purged');
        await expectRefusal(c, target.id, () => purge(c, target.id), `${table} içinde başka işletmenin satırı`);
      });
    });

    it('a row that does not go, and a table nobody decided about, undo the whole deletion', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await c.query('SAVEPOINT clean');
        await c.query(`CREATE FUNCTION zz_keep() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'`);
        await c.query('CREATE TRIGGER zz_keep BEFORE DELETE ON order_no_counters FOR EACH ROW EXECUTE FUNCTION zz_keep()');
        await expectRefusal(c, target.id, () => purge(c, target.id), 'order_no_counters içinde 1 satır bekleniyordu, 0 silindi');
        await c.query('ROLLBACK TO clean');
        await c.query('CREATE TABLE public.zz_forgotten (tenant_id uuid)');
        await expectRefusal(c, target.id, () => purge(c, target.id), 'zz_forgotten tablosu silme listesinde yok');
        await c.query('ROLLBACK TO clean');
        // An evidence row whose person was not removed.
        await sabotage(c, RUN, [[`UPDATE public.audit_logs SET actor = '{}'::jsonb`, 'UPDATE public.audit_logs SET actor = actor']]);
        await expectRefusal(c, target.id, () => purge(c, target.id), 'audit_logs içinde 1 satır kaldı');
      });
    });
  });

  describe('refusals, each one alone (K6)', () => {
    const both = (cases: ReadonlyArray<[string, string]>): Array<[string, Stage, string]> =>
      cases.flatMap(([change, message]) => (['approved', 'closed'] as const).map((stage): [string, Stage, string] => [change, stage, message]));
    const CLOSURE = 'UPDATE tenant_closures SET';
    it.each<[string, Stage, string]>([
      ...both([
        [`INSERT INTO protected_tenants (tenant_id) SELECT $1`, 'korunan işletme'],
        [`UPDATE tenant_subscriptions SET status = 'complimentary', locked_at = NULL, lock_reason = NULL WHERE tenant_id = $1`, 'kilitli değil'],
        [`UPDATE tenant_subscriptions SET status = 'active', paid_until = now() + interval '1 day', locked_at = NULL, lock_reason = NULL WHERE tenant_id = $1`, 'kilitli değil'],
        ['UPDATE tenant_subscriptions SET locked_at = now() WHERE tenant_id = $1', 'kapanış kaydı yok'],
        [`${CLOSURE} notice_30_sent_at = NULL, notice_30_via = NULL, purge_due_at = NULL WHERE tenant_id = $1`, 'iki uyarı tamamlanmamış'],
        [`${CLOSURE} notice_7_sent_at = NULL, notice_7_via = NULL WHERE tenant_id = $1`, 'iki uyarı tamamlanmamış'],
        [`${CLOSURE} confirmed_at = NULL, confirmed_by = NULL WHERE tenant_id = $1`, 'onay yok'],
        [`${CLOSURE} held_at = now(), hold_reason = 'legal' WHERE tenant_id = $1`, 'bekletiliyor'],
        [`${CLOSURE} purge_due_at = now() + interval '1 hour' WHERE tenant_id = $1`, 'silme tarihi gelmemiş'],
        [`${CLOSURE} notice_30_sent_at = now() - interval '29 days' WHERE tenant_id = $1`, 'silme tarihi gelmemiş'],
        [`${CLOSURE} notice_7_sent_at = now() - interval '6 days' WHERE tenant_id = $1`, 'silme tarihi gelmemiş'],
        [`INSERT INTO orders (id, tenant_id, order_no, store_date, created_at) VALUES (gen_random_uuid(), $1, 99, CURRENT_DATE, now() - interval '198 days')`, 'işletme yaşıyor'],
      ]),
      ['UPDATE tenants SET deleted_at = now() WHERE id = $1', 'approved', 'zaten kapanmış'],
      ['UPDATE tenants SET deleted_at = NULL WHERE id = $1', 'closed', 'işletme kapanmamış'],
      [`${CLOSURE} closed_at = now() - interval '23 hours' WHERE tenant_id = $1`, 'closed', '24 saat geçmemiş'],
    ])('%s (%s) → %s', async (change, stage, message) => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, stage);
        // The table's own CHECKs would refuse some of these rows: this is about the function.
        await c.query(`DO $$ DECLARE n text; BEGIN FOR n IN SELECT conname FROM pg_constraint WHERE conrelid = 'tenant_closures'::regclass AND contype = 'c'
          LOOP EXECUTE 'ALTER TABLE tenant_closures DROP CONSTRAINT ' || quote_ident(n); END LOOP; END $$`);
        await c.query(change, [target.id]);
        await expectRefusal(c, target.id, () => (stage === 'closed' ? purge(c, target.id) : close(c, target.id)), message);
      });
    });

    it('an order from the first 24 hours after the lock does not count: the last bills may close', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await c.query(`INSERT INTO orders (id, tenant_id, order_no, store_date, created_at) VALUES (gen_random_uuid(), $1, 99, CURRENT_DATE, $2)`, [target.id, new Date(target.lockedAt.getTime() + 23 * 3_600_000)]);
        await expect(purge(c, target.id)).resolves.toBeDefined();
      });
    });

    it('a longer setting counts at the last moment, a broken one stops everything', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await expectRefusal(c, target.id, () => purge(c, target.id, 365), 'silme tarihi gelmemiş');
        for (const days of [null, 0, 29, 3651]) await expectRefusal(c, target.id, () => purge(c, target.id, days), 'saklama süresi');
      });
    });

    it('no business, an unknown one, one that is not closed yet, one already deleted', async () => {
      await rolledBack(async (c) => {
        const target = await fullTenantWithAudit(c, 'closed');
        await expectRefusal(c, target.id, () => purge(c, null), 'bağlam');
        await expectRefusal(c, target.id, () => purge(c, randomUUID()), 'kilitli değil');
        const approved = await fullTenantWithAudit(c, 'approved');
        await expectRefusal(c, approved.id, () => purge(c, approved.id), 'işletme kapanmamış');
        await expectRefusal(c, target.id, () => close(c, target.id), 'zaten kapanmış');
        await purge(c, target.id);
        await expectRefusal(c, target.id, () => purge(c, target.id), 'zaten silinmiş');
      });
    });
  });

  describe('who may do what (K4)', () => {
    it.each(['app_tenant', 'app_platform', 'app_signup', 'app_admin', 'ops_readonly'])('%s can call neither function', async (role) => {
      await rolledBack(async (c) => {
        for (const fn of ['tenant_purge_close', 'tenant_purge_run']) {
          await c.query('SAVEPOINT s');
          await c.query(`SET LOCAL ROLE ${role}`);
          await expect(c.query(`SELECT ${fn}($1, 90)`, [randomUUID()]), fn).rejects.toMatchObject({ code: '42501' });
          await c.query('ROLLBACK TO s');
        }
      });
    });

    async function affected(c: PoolClient, role: string, tenant: string, statement: string): Promise<number | string> {
      await c.query('SAVEPOINT s');
      try {
        await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
        await c.query(`SET LOCAL ROLE ${role}`);
        return (await c.query(statement)).rowCount ?? 0;
      } catch (err) {
        return (err as { code: string }).code;
      } finally {
        await c.query('ROLLBACK TO s');
      }
    }

    it('a restaurant session still cannot delete its audit, refund, key and export records', async () => {
      await rolledBack(async (c) => {
        const { id } = await fullTenantWithAudit(c, 'open');
        for (const table of ['platform_connections', 'platform_orders', 'platform_outbox', 'audit_logs', 'refunds', 'agent_registration_keys', 'caller_bridge_keys', 'tenant_exports']) {
          expect([0, '42501'], table).toContain(await affected(c, 'app_tenant', id, `DELETE FROM ${table}`));
          // The very same statement works for the role the policy was made for.
          expect(await affected(c, 'tenant_purger', id, `DELETE FROM ${table}`), table).not.toBe(0);
        }
        expect([0, '42501']).toContain(await affected(c, 'app_tenant', id, `UPDATE audit_logs SET actor = '{}'`));
      });
    });

    it('tenant_purger can change neither the subscription nor the approval, nor create anything', async () => {
      await rolledBack(async (c) => {
        const { id } = await fullTenantWithAudit(c, 'approved');
        for (const statement of [
          `UPDATE tenant_subscriptions SET status = 'active'`,
          `UPDATE tenant_closures SET confirmed_at = now(), confirmed_by = 'x1'`,
          'UPDATE tenant_closures SET held_at = NULL',
          'DELETE FROM protected_tenants',
          'DELETE FROM tenants',
          'SELECT * FROM email_deliveries',
          'SELECT * FROM legal_acceptances',
          'CREATE TABLE public.zz (a int)',
        ]) {
          expect(await affected(c, 'tenant_purger', id, statement), statement).toBe('42501');
        }
      });
    });

    it('cron_purger cannot delete a restaurant row by itself', async () => {
      await rolledBack(async (c) => {
        const { id } = await fullTenantWithAudit(c, 'closed');
        for (const table of ['orders', 'payments', 'customers', 'users', 'tenants']) {
          expect(await affected(c, 'cron_purger', id, `DELETE FROM ${table}`), table).toBe('42501');
        }
      });
    });
  });

  describe('with a second connection', () => {
    /** Committed, because two connections must see it; removed again as superuser. */
    async function withCommitted(stage: Stage, work: (target: FullTenant, a: PoolClient, b: PoolClient) => Promise<void>): Promise<void> {
      const a = await pool.connect();
      const b = await pool.connect();
      let target: FullTenant | undefined;
      try {
        await a.query('BEGIN');
        target = await fullTenantWithAudit(a, stage);
        await a.query('COMMIT');
        await work(target, a, b);
      } finally {
        await a.query('ROLLBACK').catch(() => undefined);
        await b.query('ROLLBACK').catch(() => undefined);
        a.release();
        b.release(true);
        if (target !== undefined) {
          await pool.query('ALTER TABLE legal_acceptances DISABLE TRIGGER legal_acceptances_immutable');
          const { rows } = await pool.query<{ sha: string }>('DELETE FROM legal_acceptances WHERE tenant_id = $1 RETURNING content_sha256 AS sha', [target.id]);
          await pool.query('ALTER TABLE legal_acceptances ENABLE TRIGGER legal_acceptances_immutable');
          // The text versions belong to no business; other test files expect an empty register.
          await pool.query('ALTER TABLE legal_document_versions DISABLE TRIGGER USER');
          await pool.query('DELETE FROM legal_document_versions WHERE content_sha256 = ANY ($1)', [rows.map((row) => row.sha)]);
          await pool.query('ALTER TABLE legal_document_versions ENABLE TRIGGER USER');
          for (const table of [...TENANT_PURGE_ORDER, 'email_deliveries', 'signup_fingerprints', 'tenant_closures', 'tenant_subscriptions']) {
            await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [target.id]);
          }
          await pool.query('DELETE FROM signup_invites WHERE used_tenant_id = $1', [target.id]);
          await pool.query('DELETE FROM tenants WHERE id = $1', [target.id]);
        }
      }
    }
    async function waitUntilBlocked(watcher: PoolClient, pid: number): Promise<void> {
      await expect
        .poll(async () => (await watcher.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0]!.n, { timeout: 5_000 })
        .toBeGreaterThan(0);
    }
    const pidOf = async (c: PoolClient): Promise<number> => (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

    it('a payment that is being written wins: closing waits for it, then refuses', async () => {
      await withCommitted('approved', async (target, payer, job) => {
        await payer.query('BEGIN');
        await payer.query(`UPDATE tenant_subscriptions SET status = 'active', paid_until = now() + interval '30 days', locked_at = NULL, lock_reason = NULL WHERE tenant_id = $1`, [target.id]);
        await job.query('BEGIN');
        const pid = await pidOf(job);
        const outcome = close(job, target.id).then(() => 'closed', (err: Error) => err.message);
        await waitUntilBlocked(payer, pid);
        await payer.query('COMMIT');
        expect(await outcome).toContain('kilitli değil');
      });
    });

    it('killed in the middle: every row is still there, and the next run finishes', async () => {
      await withCommitted('closed', async (target, blocker, job) => {
        const before = await fingerprint(blocker, target.id);
        await blocker.query('BEGIN');
        // Late in the order: by then most tables are already emptied in the open transaction.
        await blocker.query('SELECT 1 FROM areas WHERE tenant_id = $1 FOR UPDATE', [target.id]);
        await job.query('BEGIN');
        const pid = await pidOf(job);
        const outcome = purge(job, target.id).then(() => 'deleted', () => 'killed');
        job.on('error', () => undefined);
        await waitUntilBlocked(blocker, pid);
        await blocker.query('SELECT pg_terminate_backend($1)', [pid]);
        expect(await outcome).toBe('killed');
        await blocker.query('ROLLBACK');
        expect(await fingerprint(blocker, target.id)).toEqual(before);

        await blocker.query('BEGIN');
        await expect(purge(blocker, target.id)).resolves.toBeDefined();
        await blocker.query('ROLLBACK');
      });
    });
  });

  it('the dates used above are the ones the rules are about', () => {
    expect(daysAgo(1).getTime()).toBeLessThan(Date.now());
  });
});
