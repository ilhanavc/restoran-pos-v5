import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** The code is ours or `HTTP_<status>`; the answer of the platform is never quoted. */
export class DeliveryPlatformError extends Error {
  constructor(readonly code: string) {
    super(`delivery platform: ${code}`);
    this.name = 'DeliveryPlatformError';
  }
}

/** No answer, or one that says nothing: the request may have done its work all the same. */
export const mayHaveArrived = (err: unknown): boolean =>
  !(err instanceof DeliveryPlatformError) || /^(TIMEOUT|NETWORK|ANSWER_TOO_LARGE|[A-Z]+_5\d\d)$/.test(err.code);

export interface PlatformResponse {
  status: number;
  text: string;
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > maxBytes) throw new DeliveryPlatformError('ANSWER_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** K6.4 — no redirect, a time limit, a size limit. Any status is an answer; no answer is an error. */
export async function callPlatform(
  o: { fetch: typeof fetch; url: string; timeoutMs: number; maxBytes: number } & Pick<RequestInit, 'method' | 'headers' | 'body'>,
): Promise<PlatformResponse> {
  try {
    const response = await o.fetch(o.url, {
      ...(o.method === undefined ? {} : { method: o.method }),
      ...(o.headers === undefined ? {} : { headers: o.headers }),
      ...(o.body === undefined ? {} : { body: o.body }),
      redirect: 'error',
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    return { status: response.status, text: await readLimited(response, o.maxBytes) };
  } catch (err) {
    if (err instanceof DeliveryPlatformError) throw err;
    const name = err instanceof Error ? err.name : '';
    throw new DeliveryPlatformError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK');
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DeliveryPlatformError('ANSWER_NOT_JSON');
  }
}

/** Not on the internet: our own machine, private networks, link-local, multicast, reserved. */
const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NOT_PUBLIC.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  // `::ffff:a.b.c.d` is compared with the IPv4 list above by Node itself; listing its prefix
  // here would match EVERY IPv4 address.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) NOT_PUBLIC.addSubnet(net, prefix, 'ipv6');

export type ResolveHost = (host: string) => Promise<string[]>;
export const resolveHost: ResolveHost = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** K6.4 — the names are ours to choose, where they point to is not. */
export async function requirePublicHost(url: string, resolve: ResolveHost): Promise<void> {
  let addresses: string[];
  try {
    addresses = await resolve(new URL(url).hostname);
  } catch {
    throw new DeliveryPlatformError('NETWORK');
  }
  const isPublic = (address: string): boolean => {
    const family = isIP(address);
    return family !== 0 && !NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6');
  };
  if (addresses.length === 0 || !addresses.every(isPublic)) throw new DeliveryPlatformError('ADDRESS_NOT_PUBLIC');
}
