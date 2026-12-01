/**
 * bootstrap-prod.ts testleri — ADR-031 K4.
 *
 * Unit: parseCliArgs sözleşmesi.
 * Entegrasyon (DATABASE_URL gerekli — lokal pos_test / CI service container):
 * fresh koşum, idempotent tekrar, dry-run rollback, parola guard'ı,
 * üretilen API key'in register kontratıyla uyumu (bcrypt.compare + pk_ prefix).
 *
 * Temizlik: yalnız bu testin ürettiği slug'lı tenant'lar silinir
 * (DELETE FROM tenants YAPILMAZ — diğer test dosyalarına saygı).
 */

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import bcrypt from 'bcryptjs';
import { createPool, createKysely } from '@restoran-pos/db';
import { createAppTenantPool } from '../src/__tests__/helpers/appTenantPool.js';
import {
  parseCliArgs,
  bootstrapProd,
  assertBypassRlsRole,
  resolveMigratorConnectionString,
  BootstrapRefusedError,
  BOOTSTRAP_FINGERPRINT,
  type BootstrapOptions,
} from './bootstrap-prod.js';

describe('parseCliArgs', () => {
  const BASE = [
    '--tenant-name',
    'Test Restoran',
    '--slug',
    'test-restoran',
    '--admin-email',
    'a@b.co',
    '--subscription',
    'trial',
    '--operator',
    'ilhan',
  ];

  it('zorunlu argümanları parse eder + default\'ları uygular', () => {
    const args = parseCliArgs(BASE);
    expect(args).toEqual({
      tenantName: 'Test Restoran',
      slug: 'test-restoran',
      adminEmail: 'a@b.co',
      adminUsername: 'admin',
      timezone: 'Europe/Istanbul',
      subscription: 'trial',
      operator: 'ilhan',
      dryRun: false,
    });
  });

  it('ADR-053 K6.4: --subscription zorunlu, varsayılanı yok; complimentary --reason ister; --operator zorunlu', () => {
    const noSub = BASE.slice(0, 6);
    expect(() => parseCliArgs([...noSub, '--operator', 'ilhan'])).toThrow('--subscription zorunlu');
    expect(() => parseCliArgs([...noSub, '--subscription', 'active', '--operator', 'ilhan'])).toThrow(
      '--subscription zorunlu',
    );
    expect(() => parseCliArgs([...noSub, '--subscription', 'complimentary', '--operator', 'ilhan'])).toThrow(
      '--reason zorunlu',
    );
    expect(() => parseCliArgs([...noSub, '--subscription', 'trial'])).toThrow('--operator zorunlu');
    const comp = parseCliArgs([...noSub, '--subscription', 'complimentary', '--reason', 'demo', '--operator', 'ilhan']);
    expect(comp.subscription).toBe('complimentary');
    expect(comp.complimentaryReason).toBe('demo');
  });

  it('opsiyonelleri ve --dry-run\'ı alır', () => {
    const args = parseCliArgs([
      ...BASE,
      '--admin-username',
      'patron',
      '--timezone',
      'Europe/Berlin',
      '--dry-run',
    ]);
    expect(args.adminUsername).toBe('patron');
    expect(args.timezone).toBe('Europe/Berlin');
    expect(args.dryRun).toBe(true);
  });

  it('--tenant-name yoksa hata fırlatır', () => {
    expect(() => parseCliArgs(BASE.slice(2))).toThrow('--tenant-name');
  });

  const SUB = ['--subscription', 'trial', '--operator', 'ilhan'];

  it('geçersiz slug\'ı reddeder (büyük harf / tire ile bitiş)', () => {
    expect(() =>
      parseCliArgs(['--tenant-name', 'X', '--slug', 'Büyük', '--admin-email', 'a@b.co', ...SUB]),
    ).toThrow('--slug');
    expect(() =>
      parseCliArgs(['--tenant-name', 'X', '--slug', 'biten-', '--admin-email', 'a@b.co', ...SUB]),
    ).toThrow('--slug');
  });

  it('geçersiz e-postayı reddeder + e-postayı küçük harfe çevirir', () => {
    expect(() =>
      parseCliArgs(['--tenant-name', 'X', '--slug', 'x', '--admin-email', 'yok', ...SUB]),
    ).toThrow('--admin-email');
    expect(
      parseCliArgs(['--tenant-name', 'X', '--slug', 'x', '--admin-email', 'A@B.CO', ...SUB]).adminEmail,
    ).toBe('a@b.co');
  });
});

describe('resolveMigratorConnectionString (ADR-054 K3.1)', () => {
  it('MIGRATOR_DATABASE_URL yoksa reddeder — DATABASE_URL yedek olarak KULLANILMAZ', () => {
    const env = { DATABASE_URL: 'postgresql://app_tenant@127.0.0.1:5432/pos' };
    expect(() => resolveMigratorConnectionString(env)).toThrow(BootstrapRefusedError);
    expect(() => resolveMigratorConnectionString(env)).toThrow(
      'MIGRATOR_DATABASE_URL tanımlı değil',
    );
  });

  it('boş MIGRATOR_DATABASE_URL de yok sayılır', () => {
    expect(() => resolveMigratorConnectionString({ MIGRATOR_DATABASE_URL: '  ' })).toThrow(
      BootstrapRefusedError,
    );
  });

  it('MIGRATOR_DATABASE_URL varsa onu döner (DATABASE_URL olsa bile)', () => {
    expect(
      resolveMigratorConnectionString({
        MIGRATOR_DATABASE_URL: 'postgresql://migrator@127.0.0.1:5432/pos',
        DATABASE_URL: 'postgresql://app_tenant@127.0.0.1:5432/pos',
      }),
    ).toBe('postgresql://migrator@127.0.0.1:5432/pos');
  });
});

const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(DATABASE_URL === undefined)('assertBypassRlsRole (ADR-054 K3.2)', () => {
  it('süper kullanıcı (dev/test) kabul edilir', async () => {
    const db = createKysely(createPool({ connectionString: DATABASE_URL! }));
    try {
      await expect(assertBypassRlsRole(db)).resolves.toBeUndefined();
    } finally {
      await db.destroy();
    }
  });

  it("production'da süper kullanıcı reddedilir (postgres BYPASSRLS'e de sahip olsa bile)", async () => {
    const db = createKysely(createPool({ connectionString: DATABASE_URL! }));
    const previous = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      await expect(assertBypassRlsRole(db)).rejects.toThrow('süper kullanıcı');
    } finally {
      if (previous === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = previous;
      await db.destroy();
    }
  });

  it('app_tenant reddedilir (rol adı mesajda)', async () => {
    const db = createKysely(createAppTenantPool(DATABASE_URL!));
    try {
      await expect(assertBypassRlsRole(db)).rejects.toThrow(BootstrapRefusedError);
      await expect(assertBypassRlsRole(db)).rejects.toThrow('"app_tenant" BYPASSRLS değil');
    } finally {
      await db.destroy();
    }
  });
});

/**
 * CLI uçtan uca (ADR-054 K6.3): betik gerçek süreç olarak koşar — main()'in
 * sıralaması (bağlantı/ön-uçuş yazmadan önce) ancak böyle kanıtlanır.
 */
// Each case spawns a tsx process (~5 s on Windows) → own timeout.
describe.skipIf(DATABASE_URL === undefined)('bootstrap-prod CLI (ADR-054 K3)', { timeout: 60_000 }, () => {
  const require = createRequire(import.meta.url);
  const TSX_CLI = require.resolve('tsx/cli');
  const SCRIPT = fileURLToPath(new URL('./bootstrap-prod.ts', import.meta.url));
  const RUN_ID = randomUUID().slice(0, 8);
  const SLUG = `bootstrap-vitest-cli-${RUN_ID}`;
  const ARGS = [
    '--tenant-name',
    'Vitest CLI',
    '--slug',
    SLUG,
    '--admin-email',
    'cli@vitest.test',
    '--subscription',
    'trial',
    '--operator',
    'vitest',
  ];

  const pool = createPool({ connectionString: DATABASE_URL! });
  const db = createKysely(pool);

  afterAll(async () => {
    await db.destroy();
  });

  function runCli(env: Record<string, string>, extraArgs: readonly string[] = []) {
    // Only the env we pass: the parent's DATABASE_URL/MIGRATOR_DATABASE_URL must
    // not leak in and mask the missing-variable case.
    const baseEnv: Record<string, string> = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      const value = process.env[key];
      if (value !== undefined) baseEnv[key] = value;
    }
    return spawnSync(process.execPath, [TSX_CLI, SCRIPT, ...ARGS, ...extraArgs], {
      env: { ...baseEnv, ADMIN_PASSWORD: 'cok-gizli-parola', ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  async function tenantCount(): Promise<number> {
    const row = await db
      .selectFrom('tenants')
      .select(db.fn.countAll().as('n'))
      .where('slug', '=', SLUG)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  it('MIGRATOR_DATABASE_URL yok (DATABASE_URL var) → çıkış 1, hiç bağlanmaz, satır yok', async () => {
    const r = runCli({ DATABASE_URL: DATABASE_URL! });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('MIGRATOR_DATABASE_URL tanımlı değil');
    expect(r.stdout).not.toContain('[bootstrap] tamam');
    expect(await tenantCount()).toBe(0);
  });

  it('app_tenant rolüyle → ön-uçuş reddi, tenants satır sayısı değişmez', async () => {
    const url = new URL(DATABASE_URL!);
    url.searchParams.set('options', '-c role=app_tenant');
    const r = runCli({ MIGRATOR_DATABASE_URL: url.toString() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"app_tenant" BYPASSRLS değil');
    expect(r.stderr).not.toContain('fatal');
    expect(await tenantCount()).toBe(0);
  });

  it('süper kullanıcıyla --dry-run → çıkış 0, raporlar, yazmaz', async () => {
    const r = runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL! }, ['--dry-run']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[bootstrap] tamam (DRY-RUN');
    expect(r.stdout).toContain('tenant: OLUŞTURULDU');
    expect(await tenantCount()).toBe(0);
  });
});

describe.skipIf(DATABASE_URL === undefined)('bootstrapProd (entegrasyon)', () => {
   
  const pool = createPool({ connectionString: DATABASE_URL! });
  const db = createKysely(pool);

  const RUN_ID = randomUUID().slice(0, 8);
  const SLUG = `bootstrap-vitest-${RUN_ID}`;
  const SLUG_DRY = `bootstrap-vitest-dry-${RUN_ID}`;

  const OPTS: BootstrapOptions = {
    tenantName: 'Vitest Pide Salonu',
    slug: SLUG,
    adminEmail: 'patron@vitest.test',
    adminUsername: 'admin',
    timezone: 'Europe/Istanbul',
    subscription: 'trial',
    operator: 'vitest',
    dryRun: false,
    adminPassword: 'cok-gizli-parola',
  };

  afterAll(async () => {
    // Yalnız kendi tenant'larımız — çocuklardan başlayarak.
    const tenants = await db
      .selectFrom('tenants')
      .select(['id'])
      .where('slug', 'like', `bootstrap-vitest-%${RUN_ID}%`)
      .execute();
    const ids = tenants.map((t) => t.id);
    if (ids.length > 0) {
      await db.deleteFrom('agents').where('tenant_id', 'in', ids).execute();
      await db.deleteFrom('users').where('tenant_id', 'in', ids).execute();
      await db.deleteFrom('tenant_settings').where('tenant_id', 'in', ids).execute();
      await db.deleteFrom('audit_logs').where('tenant_id', 'in', ids).execute();
      // tenant_subscriptions goes with ON DELETE CASCADE.
      await db.deleteFrom('tenants').where('id', 'in', ids).execute();
    }
    await db.destroy();
  });

  it('fresh koşum: tenant + settings + abonelik + admin + agent oluşturur, key döner', async () => {
    const r = await bootstrapProd(db, OPTS);

    expect(r.created).toEqual({ tenant: true, settings: true, subscription: true, admin: true, agent: true });

    // ADR-053 K6.4 — same transaction: a 15-day trial + its `subscription.created` audit row.
    const sub = await db
      .selectFrom('tenant_subscriptions')
      .select(['status', 'trial_ends_at'])
      .where('tenant_id', '=', r.tenantId)
      .executeTakeFirstOrThrow();
    expect(sub.status).toBe('trial');
    expect(sub.trial_ends_at).not.toBeNull();
    const created = await db
      .selectFrom('audit_logs')
      .select(['payload'])
      .where('tenant_id', '=', r.tenantId)
      .where('event_type', '=', 'subscription.created')
      .execute();
    expect(created).toHaveLength(1);
    expect(created[0]?.payload).toMatchObject({ status: 'trial', via: 'bootstrap', operator: 'vitest' });
    expect(r.agentApiKey).toBeDefined();

    // API key register kontratı: pk_<tenantIdShort8>_... + bcrypt.compare true
    const short = r.tenantId.replace(/-/g, '').slice(0, 8);
    expect(r.agentApiKey).toMatch(new RegExp(`^pk_${short}_`));

    const agent = await db
      .selectFrom('agents')
      .select(['api_key_hash', 'device_fingerprint'])
      .where('tenant_id', '=', r.tenantId)
      .executeTakeFirstOrThrow();
    expect(agent.device_fingerprint).toBe(BOOTSTRAP_FINGERPRINT);
     
    expect(await bcrypt.compare(r.agentApiKey!, agent.api_key_hash)).toBe(true);

    const admin = await db
      .selectFrom('users')
      .select(['role', 'email', 'password_hash'])
      .where('tenant_id', '=', r.tenantId)
      .where('username', '=', 'admin')
      .executeTakeFirstOrThrow();
    expect(admin.role).toBe('admin');
    expect(admin.email).toBe('patron@vitest.test');
    expect(await bcrypt.compare('cok-gizli-parola', admin.password_hash)).toBe(true);

    const settings = await db
      .selectFrom('tenant_settings')
      .select(['timezone'])
      .where('tenant_id', '=', r.tenantId)
      .executeTakeFirstOrThrow();
    expect(settings.timezone).toBe('Europe/Istanbul');
  });

  it('idempotent tekrar: hiçbir şey oluşturmaz, key YENİDEN ÜRETMEZ, parola istemez', async () => {
    // adminPassword bilinçli verilmiyor — mevcut admin varken gerekmemeli.
    const { adminPassword: _omit, ...rest } = OPTS;
    const r = await bootstrapProd(db, rest);

    expect(r.created).toEqual({ tenant: false, settings: false, subscription: false, admin: false, agent: false });
    expect(r.agentApiKey).toBeUndefined();

    const agentCount = await db
      .selectFrom('agents')
      .select(db.fn.countAll().as('n'))
      .where('tenant_id', '=', r.tenantId)
      .executeTakeFirstOrThrow();
    expect(Number(agentCount.n)).toBe(1);
  });

  it('dry-run: sonucu raporlar ama DB\'ye yazmaz', async () => {
    const r = await bootstrapProd(db, { ...OPTS, slug: SLUG_DRY, dryRun: true });

    expect(r.created.tenant).toBe(true); // "oluşturulACAKtı"
    expect(r.created.subscription).toBe(true);
    const inDb = await db
      .selectFrom('tenants')
      .select(['id'])
      .where('slug', '=', SLUG_DRY)
      .executeTakeFirst();
    expect(inDb).toBeUndefined();
  });

  it('admin oluşturulacaksa parola zorunlu (min 8)', async () => {
    const { adminPassword: _pw, ...noPw } = OPTS;
    await expect(
      bootstrapProd(db, {
        ...noPw,
        slug: `bootstrap-vitest-pw-${RUN_ID}`,
      }),
    ).rejects.toThrow('ADMIN_PASSWORD');
    await expect(
      bootstrapProd(db, {
        ...OPTS,
        slug: `bootstrap-vitest-pw-${RUN_ID}`,
        adminPassword: 'kisa',
      }),
    ).rejects.toThrow('ADMIN_PASSWORD');
  });
});
