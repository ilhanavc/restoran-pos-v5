import { mkdirSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TenantExportDirectory {
  /** `null` → "Verilerimi indir" is off, its endpoints answer `EXPORT_NOT_AVAILABLE`. */
  dir: string | null;
  /** Set but unusable: alarm at startup, the API still runs. */
  problem: string | null;
}

/** The release holds the web build too, so this one check covers the web root. */
const RELEASE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * ADR-066 K3.8 — `TENANT_EXPORT_DIR`: absolute, outside the release, only for this
 * program (0700). A directory that exists with wider rights is refused, not changed:
 * the setting may point at somebody else's directory by mistake.
 */
export function resolveTenantExportDir(
  env: NodeJS.ProcessEnv,
  releaseRoot: string = RELEASE_ROOT,
): TenantExportDirectory {
  const value = env['TENANT_EXPORT_DIR']?.trim() ?? '';
  if (value === '') return { dir: null, problem: null };
  const off = (problem: string): TenantExportDirectory => ({ dir: null, problem: `TENANT_EXPORT_DIR ${problem}` });
  if (!isAbsolute(value)) return off('tam yol olmalı');
  const dir = resolve(value);
  const fromRelease = relative(resolve(releaseRoot), dir);
  const outside = fromRelease === '..' || fromRelease.startsWith(`..${sep}`) || isAbsolute(fromRelease);
  if (!outside) return off('sürüm klasörünün içinde olamaz');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = statSync(dir);
    if (!stat.isDirectory()) return off('bir klasör değil');
    // Windows (development) has no such rights.
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return off('klasörü başka kullanıcılara açık, 0700 olmalı');
    }
  } catch (err) {
    return off(`açılamadı (${(err as NodeJS.ErrnoException).code ?? 'hata'})`);
  }
  return { dir, problem: null };
}
