import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';

/**
 * ADR-004 Phase 3 PR-2 — POST /print/v1/jobs/:id/result integration tests.
 *
 * Kapsam (Amendment 1 state machine):
 *   1. printing + success → success, attempts DEĞİŞMEZ
 *   2. printing + failed (attempts<3) → retry, attempts+1
 *   3. printing + failed (attempts=2 → 3) → cancelled, attempts=3
 *   4. queued + result POST → 400 PRINT_JOB_NOT_IN_PRINTING_STATE
 *   5. terminal success + tekrar success POST → 200 idempotent no-op
 *   6. random UUID → 404 PRINT_JOB_NOT_FOUND
 *
 * NOT: retry → queued cron, audit log, manuel iptal Phase 4+'a aittir.
 * Bu testler yalnız state machine kontratını ve idempotency'i doğrular.
 *
 * Test stratejisi: tenant başına izole UUID; beforeEach print_jobs
 * cleanup; afterAll cascade cleanup + pool destroy. PR-1 test
 * pattern'i ile birebir aynı.
 *
 * ADR-041 Amd4 K5 — `print_jobs` force-RLS altına alındı (mig 062). App bu
 * testlerde `app_tenant` (NOBYPASSRLS) altında koşar; sahte-yeşil riskini
 * kapatmak için `withTenant` sarımları gerçekten sınanır. Fixture/seed
 * superuser `pool`/`db` ile kalır — yalnız `buildApp`'e verilen pool
 * `appPool`/`appDb`'dir.
 */

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const AGENT_SECRET = 'test-agent-secret-min-32-chars-please-long';

const TENANT_ID = randomUUID();
const TENANT_NAME = 'Test Tenant Print Agent Result';

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  app: Express;
  agentToken: string;
}

const ctx: Partial<TestCtx> = {};

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'POST /print/v1/jobs/:id/result (ADR-004 Phase 3 PR-2)',
  () => {
    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
      // ADR-041 Amd4 K5 — app app_tenant (NOBYPASSRLS) altında; seed superuser db.
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      ctx.appPool = appPool;
      ctx.appDb = appDb;
      ctx.app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: AGENT_SECRET,
        tenantId: TENANT_ID,
        webOrigin: 'http://localhost:5173',
      });

      await db
        .insertInto('tenants')
        .values({
          id: TENANT_ID,
          name: TENANT_NAME,
          slug: `test-print-result-${TENANT_ID.slice(0, 8)}`,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      // ADR-004 §Amendment 2 — Bearer JWT auth migration. PR-1 test
      // pattern'i ile aynı; tenant cleanup CASCADE agents'i siler.
      const agentId = randomUUID();
      const apiKey = `pk_${TENANT_ID.replace(/-/g, '').slice(0, 8)}_test-fixture-key`;
      const apiKeyHash = await bcrypt.hash(apiKey, 12);
      await db
        .insertInto('agents')
        .values({
          id: agentId,
          tenant_id: TENANT_ID,
          device_fingerprint: `fp-jobs-result-${TENANT_ID.slice(0, 8)}`,
          api_key_hash: apiKeyHash,
        })
        .execute();
      ctx.agentToken = jwt.sign(
        { type: 'agent', tid: TENANT_ID },
        AGENT_SECRET,
        {
          algorithm: 'HS256',
          expiresIn: '1h',
          subject: agentId,
          jwtid: randomUUID(),
        },
      );
    });

    beforeEach(async () => {
      if (ctx.db !== undefined) {
        await ctx.db
          .deleteFrom('print_jobs')
          .where('tenant_id', '=', TENANT_ID)
          .execute();
      }
    });

    afterAll(async () => {
      if (ctx.db !== undefined) {
        await ctx.db
          .deleteFrom('print_jobs')
          .where('tenant_id', '=', TENANT_ID)
          .execute();
        await ctx.db
          .deleteFrom('tenant_settings')
          .where('tenant_id', '=', TENANT_ID)
          .execute();
        await ctx.db
          .deleteFrom('tenants')
          .where('id', '=', TENANT_ID)
          .execute();
        await ctx.db.destroy();
        if (ctx.appDb !== undefined) await ctx.appDb.destroy();
      }
    });

    it('printing + success → 200, status=success, attempts DEĞİŞMEZ', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'printing',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'success' });

      expect(res.status).toBe(200);
      expect(res.body.job).toBeDefined();
      expect(res.body.job.id).toBe(jobId);
      expect(res.body.job.status).toBe('success');
      expect(res.body.job.attempts).toBe(0);

      const row = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(row?.status).toBe('success');
      expect(row?.attempts).toBe(0);
    });

    it('printing + failed (attempts=0) → 200, status=retry, attempts=1', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'printing',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'failed', errorText: 'Printer not responding' });

      expect(res.status).toBe(200);
      expect(res.body.job.status).toBe('retry');
      expect(res.body.job.attempts).toBe(1);
      // ADR-004 Amendment 13 — agent'ın errorText'i last_error'a persist edilir.
      expect(res.body.job.lastError).toBe('Printer not responding');

      const row = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts', 'last_error'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(row?.status).toBe('retry');
      expect(row?.attempts).toBe(1);
      expect(row?.last_error).toBe('Printer not responding');
    });

    it('printing + failed (attempts=2 → 3) → 200, status=cancelled, attempts=3', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'printing',
          attempts: 2,
          payload: { kind: 'kitchen' },
        })
        .execute();

      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        // Denetim N-144 — uzun sürücü mesajı bildirimi geçersiz kılmaz, kesilir.
        .send({ status: 'failed', errorText: 'Out of paper'.padEnd(900, '.') });

      expect(res.status).toBe(200);
      expect(res.body.job.status).toBe('cancelled');
      expect(res.body.job.attempts).toBe(3);
      const stored = 'Out of paper'.padEnd(500, '.');
      expect(res.body.job.lastError).toBe(stored);

      const row = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts', 'last_error'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(row?.status).toBe('cancelled');
      expect(row?.attempts).toBe(3);
      expect(row?.last_error).toBe(stored);
    });

    it('printing + failed sonra retry + success → last_error KORUNUR (silinmez, ADR-004 Amd13 K2)', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'printing',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      // 1) İlk deneme başarısız — errorText yazılır, retry'e düşer.
      const failRes = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'failed', errorText: 'Transient spooler busy' });
      expect(failRes.body.job.status).toBe('retry');
      expect(failRes.body.job.lastError).toBe('Transient spooler busy');

      // 2) Reclaim/tekrar-claim simülasyonu: retry → printing (test kısayolu,
      //    gerçek reclaim GET /jobs/next'in işi — burada yalnız state machine
      //    ikinci ack'i almaya hazır hale getiriliyor).
      await ctx.db!
        .updateTable('print_jobs')
        .set({ status: 'printing' })
        .where('id', '=', jobId)
        .execute();

      // 3) İkinci deneme başarılı — success POST'unda errorText YOK.
      const successRes = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'success' });

      expect(successRes.status).toBe(200);
      expect(successRes.body.job.status).toBe('success');
      // K2 — success errorText göndermez ama önceki last_error SİLİNMEZ.
      expect(successRes.body.job.lastError).toBe('Transient spooler busy');

      const row = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'last_error'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(row?.status).toBe('success');
      expect(row?.last_error).toBe('Transient spooler busy');
    });

    it('errorText boş string ("") → "yok" sayılır, önceki last_error EZİLMEZ', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'printing',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      // 1) Gerçek bir hata yazılır.
      await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'failed', errorText: 'Real error' });

      await ctx.db!
        .updateTable('print_jobs')
        .set({ status: 'printing' })
        .where('id', '=', jobId)
        .execute();

      // 2) İkinci deneme "başarısız" ama errorText boş string — önceki
      //    gerçek hatayı EZMEMELİ (db-migration-guard önerisi).
      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'failed', errorText: '' });

      expect(res.status).toBe(200);
      expect(res.body.job.lastError).toBe('Real error');
    });

    it('N-17: a late answer for a job claimed again since is ignored; the current claim is accepted', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({ id: jobId, tenant_id: TENANT_ID, status: 'printing', attempts: 0, payload: { kind: 'kitchen' } })
        .execute();
      const claim = async (): Promise<string> => {
        await ctx.db!.updateTable('print_jobs').set({ status: 'printing' }).where('id', '=', jobId).execute();
        const row = await ctx.db!
          .selectFrom('print_jobs')
          .select('updated_at')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        return row.updated_at.toISOString();
      };
      const report = (claimedAt: string) =>
        request(ctx.app!)
          .post(`/print/v1/jobs/${jobId}/result`)
          .set('Authorization', `Bearer ${ctx.agentToken!}`)
          .send({ status: 'success', claimedAt });

      const first = await claim();
      await new Promise((r) => setTimeout(r, 5));
      const second = await claim();
      const late = await report(first);
      expect([late.status, late.body.job.status]).toEqual([200, 'printing']);
      const current = await report(second);
      expect([current.status, current.body.job.status]).toEqual([200, 'success']);
    });

    it('queued + result POST → 400 PRINT_JOB_NOT_IN_PRINTING_STATE', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'queued',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'success' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PRINT_JOB_NOT_IN_PRINTING_STATE');
      expect(res.body.error.message_key).toBe(
        'error.print.jobNotInPrintingState',
      );

      // DB durumu DEĞİŞMEMİŞ olmalı (atomik UPDATE guard'ı sayesinde).
      const row = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(row?.status).toBe('queued');
      expect(row?.attempts).toBe(0);
    });

    it('terminal success + tekrar success POST → 200 idempotent no-op (updated_at DEĞİŞMEZ)', async () => {
      const jobId = randomUUID();
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: jobId,
          tenant_id: TENANT_ID,
          status: 'success',
          attempts: 0,
          payload: { kind: 'kitchen' },
        })
        .execute();

      // İlk halini oku (updated_at karşılaştırması için).
      const before = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts', 'updated_at'])
        .where('id', '=', jobId)
        .executeTakeFirst();

      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${jobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'success' });

      expect(res.status).toBe(200);
      expect(res.body.job.status).toBe('success');
      expect(res.body.job.attempts).toBe(0);

      const after = await ctx.db!
        .selectFrom('print_jobs')
        .select(['status', 'attempts', 'updated_at'])
        .where('id', '=', jobId)
        .executeTakeFirst();
      expect(after?.status).toBe('success');
      expect(after?.attempts).toBe(0);
      // updated_at DEĞİŞMEMİŞ — atomik UPDATE 0 row affected, fallback
      // SELECT idempotent no-op olarak mevcut row'u döndürdü.
      expect(after?.updated_at.getTime()).toBe(before?.updated_at.getTime());
    });

    it('random UUID (yok) → 404 PRINT_JOB_NOT_FOUND', async () => {
      const randomJobId = randomUUID();
      const res = await request(ctx.app!)
        .post(`/print/v1/jobs/${randomJobId}/result`)
        .set('Authorization', `Bearer ${ctx.agentToken!}`)
        .send({ status: 'success' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PRINT_JOB_NOT_FOUND');
      expect(res.body.error.message_key).toBe('error.print.jobNotFound');
    });
  },
);
