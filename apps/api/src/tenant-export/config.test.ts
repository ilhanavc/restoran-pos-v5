import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTenantExportDir } from './config.js';

describe('TENANT_EXPORT_DIR (ADR-066 K3.8)', () => {
  let root: string;
  const resolveDir = (value: string | undefined): ReturnType<typeof resolveTenantExportDir> =>
    resolveTenantExportDir(value === undefined ? {} : { TENANT_EXPORT_DIR: value }, join(root, 'release'));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'export-dir-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([undefined, '', '  '])('is silently off for %j', (value) => {
    expect(resolveDir(value)).toEqual({ dir: null, problem: null });
  });

  it('makes the directory for this program only', () => {
    const dir = join(root, 'var', 'exports');

    expect(resolveDir(dir)).toEqual({ dir, problem: null });
    expect(statSync(dir).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('accepts a sibling whose name starts like the release', () => {
    expect(resolveDir(join(root, 'release-files')).problem).toBeNull();
  });

  it('refuses a relative path, the release itself and anything inside it', () => {
    expect(resolveDir('exports').problem).toMatch(/tam yol/);
    for (const dir of [join(root, 'release'), join(root, 'release', 'apps', 'web', 'dist')]) {
      expect(resolveDir(dir)).toEqual({ dir: null, problem: expect.stringMatching(/sürüm klasörünün içinde/) });
      expect(existsSync(dir)).toBe(false);
    }
  });

  it('refuses a file', () => {
    writeFileSync(join(root, 'dosya'), '');
    expect(resolveDir(join(root, 'dosya'))).toEqual({ dir: null, problem: expect.stringMatching(/açılamadı|klasör değil/) });
  });

  it.skipIf(process.platform === 'win32')('refuses a directory others can read, and leaves its rights alone', () => {
    chmodSync(root, 0o755);
    expect(resolveDir(root)).toEqual({ dir: null, problem: expect.stringMatching(/0700/) });
    expect(statSync(root).mode & 0o777).toBe(0o755);
  });
});
