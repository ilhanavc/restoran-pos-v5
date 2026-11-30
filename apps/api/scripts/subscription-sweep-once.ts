/**
 * ADR-053 K4 — run the subscription sweep ONCE by hand (after a deploy, do not
 * wait for the night: [[feedback_dry_run_scheduled_job_before_waiting]]).
 *
 *   --dry-run   read-only: prints the candidates and the "no subscription row"
 *               count; `lock_subscription()` is NOT called.
 *   (default)   one real sweep, exactly what the hourly job does, plus the
 *               K4.8 orphan check.
 *
 * Runs as `cron_purger` (refuses any other role — the sweep's privileges are
 * the point of the check) and needs `TENANT_ID` (the live restaurant is never
 * passed to the lock function; without it the script refuses).
 *
 * A lock made here updates only this process's cache; the API picks it up on
 * its next 30 s refresh (ADR-053 K3.4).
 *
 * Usage (from apps/api):
 *   CRON_DATABASE_URL='postgresql://cron_purger:…' TENANT_ID=<uuid> \
 *     ./node_modules/.bin/tsx scripts/subscription-sweep-once.ts [--dry-run]
 */
import process from 'node:process';
import { sql } from 'kysely';
import { createPool, createKysely } from '@restoran-pos/db';
import {
  countTenantsWithoutSubscription,
  listSweepCandidates,
  runSubscriptionSweep,
} from '../src/cron/subscription-sweep.js';

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const connectionString = process.env.CRON_DATABASE_URL;
  const liveTenantId = process.env.TENANT_ID;
  if (connectionString === undefined || connectionString === '') {
    console.error('CRON_DATABASE_URL gerekli (cron_purger bağlantısı).');
    process.exit(1);
  }
  if (liveTenantId === undefined || liveTenantId === '') {
    console.error('TENANT_ID gerekli — canlı işletme süpürmeden korunur (ADR-053 K4.7).');
    process.exit(1);
  }

  const db = createKysely(createPool({ connectionString, max: 1 }));
  try {
    const who = await sql<{ u: string }>`SELECT current_user AS u`.execute(db);
    const role = who.rows[0]?.u;
    if (role !== 'cron_purger') {
      console.error(`Bağlantı rolü cron_purger değil (${role ?? 'bilinmiyor'}) — reddedildi.`);
      process.exitCode = 1;
      return;
    }

    if (dryRun) {
      const candidates = await listSweepCandidates(db);
      const missingRows = await countTenantsWithoutSubscription(db);
      const live = liveTenantId.toLowerCase();
      console.log(
        JSON.stringify(
          {
            mode: 'dry-run',
            candidates: candidates.map((id) => ({ tenantId: id, liveTenant: id.toLowerCase() === live })),
            missingRows,
          },
          null,
          2,
        ),
      );
      return;
    }

    const result = await runSubscriptionSweep(
      { db, liveTenantId, captureError: () => undefined },
      { checkOrphans: true },
    );
    console.log(JSON.stringify({ mode: 'run', ...result }, null, 2));
    if (result.failed > 0) process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
