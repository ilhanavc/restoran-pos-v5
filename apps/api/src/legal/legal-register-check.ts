import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  LEGAL_DOCUMENT_KINDS,
  LEGAL_DOCUMENTS,
  type LegalDocumentManifest,
} from '@restoran-pos/shared-types';

/**
 * ADR-057 K3.5 — startup check: with `SIGNUP_ENABLED=1`, the manifest's
 * (kind, version, digest) must equal the register's current row for every
 * kind. A mismatch (or an empty register, or a DB error) is logged and sent to
 * Sentry with a fixed text, and the signup routes (ADR-055 PR-2) must then
 * behave as 404. The API never stops: the restaurant's service is unaffected.
 * With signup closed no query is made at all.
 */

export interface LegalRegisterRow {
  readonly document_kind: string;
  readonly document_version: string;
  readonly content_sha256: string;
}

export type LegalRegisterState = 'not_checked' | 'current' | 'mismatch' | 'error';

export interface LegalRegisterCheckDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads the current (`superseded_at IS NULL`) register rows — app pool, `app_tenant` SELECT (mig 078). */
  readonly readCurrentRows: () => Promise<readonly LegalRegisterRow[]>;
  readonly logger: { error(msg: string): void };
  readonly captureError: (err: unknown) => unknown;
  /** Tests only; defaults to `LEGAL_DOCUMENTS`. */
  readonly manifest?: LegalDocumentManifest;
}

export interface LegalRegisterGate {
  /** Resolves once the check has run; never rejects. */
  readonly ready: Promise<LegalRegisterState>;
  /** `true` only after a successful check found the register current. ADR-055 PR-2's signup routes 404 otherwise. */
  isLegalRegisterCurrent(): boolean;
}

const MISMATCH_PROBLEM =
  'SIGNUP_ENABLED=1 ama hukuki metin kütüğü manifestle uyuşmuyor ya da boş — kayıt uçları 404 davranır (ADR-057 K3.5)';
const ERROR_PROBLEM = 'SIGNUP_ENABLED=1 ama hukuki metin kütüğü okunamadı — kayıt uçları 404 davranır (ADR-057 K3.5)';

/** One check; never throws. */
export async function checkLegalRegister(deps: LegalRegisterCheckDeps): Promise<LegalRegisterState> {
  if (deps.env['SIGNUP_ENABLED'] !== '1') return 'not_checked';
  const manifest = deps.manifest ?? LEGAL_DOCUMENTS;
  let rows: readonly LegalRegisterRow[];
  try {
    rows = await deps.readCurrentRows();
  } catch (err) {
    // Only the fixed text + a pg error code: a raw DB message/stack may carry hosts or SQL.
    report(deps, ERROR_PROBLEM, errorCode(err));
    return 'error';
  }
  const isCurrent =
    rows.length === LEGAL_DOCUMENT_KINDS.length &&
    LEGAL_DOCUMENT_KINDS.every((kind) =>
      rows.some(
        (row) =>
          row.document_kind === kind &&
          row.document_version === manifest[kind].version &&
          row.content_sha256 === manifest[kind].sha256,
      ),
    );
  if (!isCurrent) {
    report(deps, MISMATCH_PROBLEM);
    return 'mismatch';
  }
  return 'current';
}

/** Starts the check once at startup and keeps its result for the signup routes. */
export function startLegalRegisterCheck(deps: LegalRegisterCheckDeps): LegalRegisterGate {
  let state: LegalRegisterState = 'not_checked';
  const run = async (): Promise<LegalRegisterState> => {
    state = await checkLegalRegister(deps);
    return state;
  };
  // Even a throwing logger/Sentry must not become an unhandled rejection at startup;
  // the gate then stays closed (fail-closed: `state` is not 'current').
  const ready = run().catch((): LegalRegisterState => {
    state = 'error';
    return state;
  });
  return { ready, isLegalRegisterCurrent: () => state === 'current' };
}

export function createKyselyLegalRegisterReader(db: Kysely<DB>): () => Promise<readonly LegalRegisterRow[]> {
  return () =>
    db
      .selectFrom('legal_document_versions')
      .select(['document_kind', 'document_version', 'content_sha256'])
      .where('superseded_at', 'is', null)
      .execute();
}

function report(deps: LegalRegisterCheckDeps, problem: string, code?: string): void {
  const suffix = code === undefined ? '' : ` (kod ${code})`;
  deps.logger.error(`[legal] ${problem}${suffix}`);
  deps.captureError(new Error(`[legal] ${problem}${suffix}`));
}

/** A short alphanumeric error code (e.g. pg `42501`, `ECONNREFUSED`), never the message. */
function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const { code } = err;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : undefined;
}
