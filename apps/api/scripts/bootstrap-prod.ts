/**
 * Prod tenant bootstrap — ADR-031 K4.
 *
 * Oluşturur (idempotent): tenant (name = fiş başlığında basılan işletme adı)
 * + tenant_settings (yalnız timezone — Migration 026 sonrası tek kolon)
 * + admin kullanıcı (bcrypt cost 12)
 * + ilk `agents` satırı (Print Agent auth — Manager UI yok, ADR-004 Amendment 2;
 *   bu satır olmadan /agent/register 401 döner, yazıcı bağlanamaz).
 *
 * İdempotency: sabit UUID KULLANMAZ (prod!). Doğal anahtarlar üzerinden
 * select-then-insert: tenants.slug (UNIQUE) → users(tenant_id, username)
 * → agents(tenant_id, device_fingerprint='bootstrap-initial').
 * Tekrar koşumda hiçbir satır değişmez; agent API key YENİDEN ÜRETİLMEZ
 * (plaintext yalnız ilk üretimde BİR KEZ basılır).
 *
 * `seed.ts` DEĞİL: seed dev-only'dir (sabit UUID + demo veri + dev şifreler).
 *
 * Kullanım (sunucuda, /srv/restoran-pos/current/apps/api içinden — ADR-047):
 *   ADMIN_PASSWORD='...' ./node_modules/.bin/tsx scripts/bootstrap-prod.ts \
 *     --tenant-name "Restoran Adı" --slug restoran-adi \
 *     --admin-email admin@example.com [--admin-username admin] \
 *     --subscription trial|complimentary [--reason demo|…] --operator <kısa ad> \
 *     [--timezone Europe/Istanbul] [--dry-run]
 *
 * Bağlantı: YALNIZ MIGRATOR_DATABASE_URL (ADR-054 K3). DATABASE_URL yedeği
 * kaldırıldı: prod api.env'deki DATABASE_URL `app_tenant`'tır, yani yedek
 * öneki unutan operatörü yanlış role düşürürdü. Yazmadan önce rol ön-uçuşu:
 * bağlı rol BYPASSRLS (ya da dev/test'te süper kullanıcı) değilse çıkar.
 * Çıktıdaki TENANT_ID değeri /etc/restoran-pos/api.env'e eklenir (ADR-031 K4
 * DoD: env TENANT_ID = bootstrap tenant UUID eşleşmesi).
 */

import { randomUUID } from 'node:crypto';
import process from 'node:process';
import bcrypt from 'bcryptjs';
import { sql } from 'kysely';
import { createPool, createKysely } from '@restoran-pos/db';
import { createTrial, setComplimentary, type ChangeContext } from '../src/subscriptions/service.js';
import {
  generateAgentApiKey,
  hashAgentApiKey,
} from '../src/routes/print-jobs.js';

type Db = ReturnType<typeof createKysely>;

/** Bootstrap'in yarattığı ilk agents satırının sabit fingerprint'i.
 *  Gerçek Print Agent kendi cihaz fingerprint'iyle register olur ve register
 *  flow'u api_key_hash'i bu satırdan kopyalayarak YENİ satır ekler. */
export const BOOTSTRAP_FINGERPRINT = 'bootstrap-initial';

// bcrypt cost 12 — apps/api auth ile aynı (seed.ts yorumu + BCRYPT_COST).
const BCRYPT_COST = 12;

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CliArgs {
  tenantName: string;
  slug: string;
  adminEmail: string;
  adminUsername: string;
  timezone: string;
  /** ADR-053 K6.4 — required, no default: every new customer is a conscious choice. */
  subscription: 'trial' | 'complimentary';
  /** Required with `complimentary` (K7 enum code). */
  complimentaryReason?: string;
  /** Operator handle for the `subscription.created` audit row (K7). */
  operator: string;
  dryRun: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new Error(`${flag} bir değer bekliyor`);
    }
    return v;
  };

  const tenantName = get('--tenant-name');
  if (tenantName === undefined || tenantName.trim() === '') {
    throw new Error('--tenant-name zorunlu (fiş başlığında basılan işletme adı)');
  }
  const slug = get('--slug');
  if (slug === undefined || !SLUG_RE.test(slug)) {
    throw new Error(
      '--slug zorunlu; yalnız küçük harf/rakam/tire, tire ile başlayıp bitemez (ör. pide-lokantasi)',
    );
  }
  const adminEmail = get('--admin-email');
  if (adminEmail === undefined || !adminEmail.includes('@')) {
    throw new Error('--admin-email zorunlu ve geçerli bir e-posta olmalı');
  }
  const subscription = get('--subscription');
  if (subscription !== 'trial' && subscription !== 'complimentary') {
    throw new Error(
      '--subscription zorunlu: trial (15 gün deneme) ya da complimentary (ücretsiz iç hesap) — varsayılan yok (ADR-053 K6.4)',
    );
  }
  const complimentaryReason = get('--reason');
  if (subscription === 'complimentary' && complimentaryReason === undefined) {
    throw new Error('--subscription complimentary için --reason zorunlu (reference_customer | demo | goodwill | other)');
  }
  const operator = get('--operator');
  if (operator === undefined) {
    throw new Error('--operator zorunlu (abonelik kaydını açan kişinin kısa adı, ör. ilhan)');
  }

  return {
    tenantName: tenantName.trim(),
    slug,
    adminEmail: adminEmail.trim().toLowerCase(),
    adminUsername: get('--admin-username') ?? 'admin',
    timezone: get('--timezone') ?? 'Europe/Istanbul',
    subscription,
    ...(complimentaryReason === undefined ? {} : { complimentaryReason }),
    operator,
    dryRun: argv.includes('--dry-run'),
  };
}

export interface BootstrapOptions extends CliArgs {
  /** Admin INSERT gerekiyorsa zorunlu (min 8 karakter); mevcut admin varsa kullanılmaz. */
  adminPassword?: string;
}

export interface BootstrapResult {
  tenantId: string;
  created: { tenant: boolean; settings: boolean; subscription: boolean; admin: boolean; agent: boolean };
  /** Yalnız agents satırı BU koşumda oluşturulduysa döner — bir kez göster. */
  agentApiKey?: string;
}

/** dry-run transaction rollback sentinel'i. */
class DryRunRollback extends Error {
  readonly result: BootstrapResult;
  constructor(result: BootstrapResult) {
    super('dry-run rollback');
    this.result = result;
  }
}

export async function bootstrapProd(
  db: Db,
  opts: BootstrapOptions,
): Promise<BootstrapResult> {
  let result: BootstrapResult | undefined;

  try {
    await db.transaction().execute(async (trx) => {
      // 1) tenant — doğal anahtar: slug (UNIQUE)
      const existingTenant = await trx
        .selectFrom('tenants')
        .select(['id'])
        .where('slug', '=', opts.slug)
        .executeTakeFirst();

      const tenantId = existingTenant?.id ?? randomUUID();
      const createdTenant = existingTenant === undefined;
      if (createdTenant) {
        await trx
          .insertInto('tenants')
          .values({ id: tenantId, name: opts.tenantName, slug: opts.slug })
          .execute();
      }

      // 2) tenant_settings — yalnız timezone (business_day_cutoff_hour
      //    Migration 026'da DROP edildi; ADR-031 K4).
      const settingsInsert = await trx
        .insertInto('tenant_settings')
        .values({ tenant_id: tenantId, timezone: opts.timezone })
        .onConflict((oc) => oc.column('tenant_id').doNothing())
        .executeTakeFirst();
      const createdSettings =
        Number(settingsInsert.numInsertedOrUpdatedRows ?? 0n) > 0;

      // 2b) ADR-053 K6.4 — subscription row, same transaction. An existing row
      //     is never touched (re-runs stay idempotent; changes go through
      //     scripts/subscription.ts).
      const existingSubscription = await trx
        .selectFrom('tenant_subscriptions')
        .select(['tenant_id'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      let createdSubscription = false;
      if (existingSubscription === undefined) {
        // The very first bootstrap runs before TENANT_ID exists, so it may be
        // unset; when it IS set it must be a uuid, or the live-tenant barrier
        // (K6.3) would compare against garbage (security review 2026-11-30).
        const liveTenantId = process.env['TENANT_ID'] ?? '';
        if (liveTenantId !== '' && !UUID_RE.test(liveTenantId)) {
          throw new BootstrapRefusedError(
            '[bootstrap] reddedildi: TENANT_ID tanımlı ama geçerli bir uuid değil — canlı işletme bariyeri çalışamaz; hiçbir şey yazılmadı.',
          );
        }
        const ctx: ChangeContext = {
          operator: opts.operator,
          via: 'bootstrap',
          liveTenantId,
          now: new Date(),
        };
        if (opts.subscription === 'trial') {
          await createTrial(trx, tenantId, ctx);
        } else {
          await setComplimentary(trx, tenantId, opts.complimentaryReason ?? '', ctx);
        }
        createdSubscription = true;
      }

      // 3) admin kullanıcı — doğal anahtar: (tenant_id, username)
      const existingAdmin = await trx
        .selectFrom('users')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('username', '=', opts.adminUsername)
        .executeTakeFirst();

      let createdAdmin = false;
      if (existingAdmin === undefined) {
        if (opts.adminPassword === undefined || opts.adminPassword.length < 8) {
          throw new Error(
            'ADMIN_PASSWORD env zorunlu (min 8 karakter) — admin kullanıcı bu koşumda oluşturulacak',
          );
        }
        await trx
          .insertInto('users')
          .values({
            id: randomUUID(),
            tenant_id: tenantId,
            role: 'admin',
            username: opts.adminUsername,
            email: opts.adminEmail,
            password_hash: await bcrypt.hash(opts.adminPassword, BCRYPT_COST),
          })
          .execute();
        createdAdmin = true;
      }

      // 4) ilk agents satırı — doğal anahtar: (tenant_id, BOOTSTRAP_FINGERPRINT).
      //    Var ise API key YENİDEN ÜRETİLMEZ (plaintext geri getirilemez;
      //    kayıpsa scripts/rotate-agent-key.ts, deploy.md).
      const existingAgent = await trx
        .selectFrom('agents')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('device_fingerprint', '=', BOOTSTRAP_FINGERPRINT)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();

      let agentApiKey: string | undefined;
      let createdAgent = false;
      if (existingAgent === undefined) {
        agentApiKey = generateAgentApiKey(tenantId);
        await trx
          .insertInto('agents')
          .values({
            id: randomUUID(),
            tenant_id: tenantId,
            device_fingerprint: BOOTSTRAP_FINGERPRINT,
            api_key_hash: await hashAgentApiKey(agentApiKey),
          })
          .execute();
        createdAgent = true;
      }

      const r: BootstrapResult = {
        tenantId,
        created: {
          tenant: createdTenant,
          settings: createdSettings,
          subscription: createdSubscription,
          admin: createdAdmin,
          agent: createdAgent,
        },
        ...(agentApiKey === undefined ? {} : { agentApiKey }),
      };

      if (opts.dryRun) {
        throw new DryRunRollback(r);
      }
      result = r;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) {
      result = err.result;
    } else {
      throw err;
    }
  }

  if (result === undefined) {
    throw new Error('bootstrap sonucu üretilemedi (beklenmedik durum)');
  }
  return result;
}

/** Operator-facing refusal: printed without a stack, exit code 1 (ADR-054 K3). */
export class BootstrapRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapRefusedError';
  }
}

/**
 * ADR-054 K3.1 — the CLI connects ONLY through MIGRATOR_DATABASE_URL. There is
 * deliberately no DATABASE_URL fallback: on the prod server DATABASE_URL is the
 * `app_tenant` role (finding g), so a fallback picks the wrong role exactly
 * when the operator forgets the prefix. Called before any connection is made.
 */
export function resolveMigratorConnectionString(env: NodeJS.ProcessEnv): string {
  const url = env['MIGRATOR_DATABASE_URL'];
  if (url === undefined || url.trim() === '') {
    throw new BootstrapRefusedError(
      '[bootstrap] reddedildi: MIGRATOR_DATABASE_URL tanımlı değil — veritabanına hiç bağlanılmadı. ' +
        'Bootstrap yalnız migrator rolüyle koşar; DATABASE_URL (app_tenant) yedek olarak KULLANILMAZ. ' +
        'Komutu MIGRATOR_DATABASE_URL=… önekiyle yeniden koş (docs/ops/deploy.md §10.3, bootstrap satırı).',
    );
  }
  return url;
}

/**
 * ADR-054 K3.2 — role preflight before the first write. `bootstrapProd()`
 * itself does not use `withTenant`, so it needs a role that bypasses RLS
 * (`migrator`); a superuser is tolerated for dev/test. After mig 074 an
 * `app_tenant` run would fail anyway with 42501 on the tenants INSERT — this
 * check only makes the refusal clean and explicit, before any statement.
 */
export async function assertBypassRlsRole(db: Db): Promise<void> {
  const result = await sql<{ role: string; rolbypassrls: boolean; rolsuper: boolean }>`
    select current_user::text as role, r.rolbypassrls, r.rolsuper
      from pg_roles r
     where r.rolname = current_user
  `.execute(db);
  const row = result.rows[0];
  // Superuser is refused in production: the documented runner there is
  // `migrator` (ADR-054 K3, security review 2026-11-29). `postgres` also has
  // BYPASSRLS, so the superuser case must be checked on its own. Outside
  // production (dev/test DBs are created by `postgres`) a superuser is fine.
  const superuserRefused = process.env['NODE_ENV'] === 'production' && row?.rolsuper === true;
  if (superuserRefused) {
    throw new BootstrapRefusedError(
      `[bootstrap] reddedildi: bağlı rol "${row.role}" süper kullanıcı — production'da bootstrap yalnız migrator rolüyle koşar; hiçbir şey yazılmadı ` +
        '(docs/ops/deploy.md §10.3, bootstrap satırı).',
    );
  }
  if (row === undefined || !(row.rolbypassrls || row.rolsuper)) {
    const role = row?.role ?? 'bilinmiyor';
    throw new BootstrapRefusedError(
      `[bootstrap] reddedildi: bağlı rol "${role}" BYPASSRLS değil — hiçbir şey yazılmadı. ` +
        'Bootstrap yalnız migrator rolüyle koşar; MIGRATOR_DATABASE_URL migrator kullanıcısını göstermeli ' +
        '(docs/ops/deploy.md §10.3, bootstrap satırı).',
    );
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  const connectionString = resolveMigratorConnectionString(process.env);

  const pool = createPool({ connectionString });
  const db = createKysely(pool);

  try {
    await assertBypassRlsRole(db);

    const result = await bootstrapProd(db, {
      ...args,
      ...(process.env.ADMIN_PASSWORD === undefined
        ? {}
        : { adminPassword: process.env.ADMIN_PASSWORD }),
    });

    const mode = args.dryRun ? ' (DRY-RUN — hiçbir şey yazılmadı)' : '';
    console.log(`[bootstrap] tamam${mode}.`);
    console.log(
      `[bootstrap] tenant: ${result.created.tenant ? 'OLUŞTURULDU' : 'mevcut'} · ` +
        `settings: ${result.created.settings ? 'OLUŞTURULDU' : 'mevcut'} · ` +
        `abonelik: ${result.created.subscription ? `OLUŞTURULDU (${args.subscription})` : 'mevcut (dokunulmadı)'} · ` +
        `admin: ${result.created.admin ? 'OLUŞTURULDU' : 'mevcut'} · ` +
        `agent: ${result.created.agent ? 'OLUŞTURULDU' : 'mevcut'}`,
    );
    console.log('');
    console.log(`TENANT_ID=${result.tenantId}`);
    console.log('  → /etc/restoran-pos/api.env dosyasına ekle, sonra: pm2 restart pos-api');

    if (result.agentApiKey !== undefined) {
      console.log('');
      console.log('=== PRINT AGENT API KEY — YALNIZ BU KOŞUMDA GÖSTERİLİR ===');
      console.log(result.agentApiKey);
      console.log('  → Print Agent config (%PROGRAMDATA%\\restoran-pos\\print-agent.json) apiKey alanına gir.');
      // Denetim N-200/N-201 — iptal edip yeniden koşmak aynı cihaz kaydını ikinci kez
      // eklemeye çalışır ve düşer; bu eski biçimli anahtar yalnız sunucunun
      // varsayılan işletmesinde geçerlidir.
      console.log('  → Yalnız sunucunun varsayılan işletmesinde (TENANT_ID) geçerlidir.');
      console.log('  → Kaybedersen ya da ikinci bir işletme için: scripts/rotate-agent-key.ts ile yeni anahtar üret.');
    }
  } finally {
    // Kysely.destroy() pool'u kapatır; ayrıca pool.end() çağırma (seed.ts notu).
    await db.destroy();
  }
}

// Test import'unda main koşmasın (vitest bu dosyayı import eder).
const isDirectRun = process.argv[1]?.endsWith('bootstrap-prod.ts') === true;
if (isDirectRun) {
  main().catch((err: unknown) => {
    if (err instanceof BootstrapRefusedError) {
      console.error(err.message);
    } else {
      console.error('[bootstrap] fatal:', err);
    }
    process.exit(1);
  });
}
