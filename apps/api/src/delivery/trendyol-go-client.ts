import { openSecret, sealSecret } from '../platform/secret-seal.js';
import type { DeliveryConnection } from '@restoran-pos/db';
import { CREDENTIALS_KEY_VERSION, type TrendyolGoConfig } from './config.js';
import { TrendyolGoPackageSchema, parseBody, type TrendyolGoPackageBody } from './schemas.js';

/** The code is ours or `HTTP_<status>`; the answer of the platform is never quoted. */
export class DeliveryPlatformError extends Error {
  constructor(readonly code: string) {
    super(`delivery platform: ${code}`);
    this.name = 'DeliveryPlatformError';
  }
}

export interface TrendyolGoCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

type Row = Pick<DeliveryConnection, 'tenantId' | 'connectionId'>;
const purpose = (row: Row) =>
  ({ use: 'delivery', platform: 'trendyol_go', tenantId: row.tenantId, connectionId: row.connectionId }) as const;

export function sealTrendyolGoCredentials(key: Buffer, row: Row, credentials: TrendyolGoCredentials): string {
  return sealSecret(key, Buffer.from(JSON.stringify([credentials.apiKey, credentials.apiSecret]), 'utf8'), purpose(row));
}

function openCredentials(key: Buffer, connection: DeliveryConnection): TrendyolGoCredentials {
  const opened =
    connection.credentialsSealed === null || connection.credentialsKeyVersion !== CREDENTIALS_KEY_VERSION
      ? null
      : openSecret(key, connection.credentialsSealed, purpose(connection));
  if (opened === null) throw new DeliveryPlatformError('CREDENTIALS_UNREADABLE');
  const [apiKey, apiSecret] = JSON.parse(opened.toString('utf8')) as [string, string];
  return { apiKey, apiSecret };
}

const TIMEOUT_MS = 3_000;
const MAX_BYTES = 256 * 1024;

async function readLimited(response: Response): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > MAX_BYTES) throw new DeliveryPlatformError('ANSWER_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * K6.1 — the order as the platform knows it, read with the key of THIS restaurant. The
 * webhook is only a hint: its content is never used, so a forged one shows nothing.
 */
export async function fetchTrendyolGoPackage(
  deps: { config: TrendyolGoConfig; fetch: typeof fetch },
  connection: DeliveryConnection,
  packageId: string,
): Promise<TrendyolGoPackageBody> {
  const { apiKey, apiSecret } = openCredentials(deps.config.credentialsKey, connection);
  const supplierId = connection.externalSupplierId ?? '';
  // Both go into the path; the caller checked the package id.
  if (!/^\d{1,20}$/.test(supplierId)) throw new DeliveryPlatformError('SUPPLIER_ID_INVALID');
  let body: unknown;
  try {
    const response = await deps.fetch(`${deps.config.apiUrl}/order/meal/suppliers/${supplierId}/packages/${packageId}`, {
      headers: {
        authorization: `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, 'utf8').toString('base64')}`,
        'user-agent': `${supplierId} - RestoranPOS`,
        'x-agentname': 'RestoranPOS',
        'x-executor-user': deps.config.executorEmail,
        accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new DeliveryPlatformError(`HTTP_${String(response.status)}`);
    }
    body = JSON.parse(await readLimited(response));
  } catch (err) {
    if (err instanceof DeliveryPlatformError) throw err;
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') throw new DeliveryPlatformError('TIMEOUT');
    throw new DeliveryPlatformError(err instanceof SyntaxError ? 'ANSWER_NOT_JSON' : 'NETWORK');
  }
  // The documentation shows the list only; one package may come in the same envelope.
  const envelope = body as { content?: unknown } | null;
  const found: unknown = Array.isArray(envelope?.content)
    ? envelope.content.find((p: unknown) => (p as { id?: unknown } | null)?.id === packageId)
    : body;
  const order = parseBody(TrendyolGoPackageSchema, found);
  if (order.id !== packageId || String(order.supplierId) !== supplierId || String(order.storeId) !== connection.externalVendorId) {
    throw new DeliveryPlatformError('OTHER_SHOP');
  }
  return order;
}
