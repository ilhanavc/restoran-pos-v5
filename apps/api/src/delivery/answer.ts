import type { PlatformOrderWork } from '@restoran-pos/db';

/** What a platform made of a message, in the words the worker decides by. */
export type PlatformAnswer =
  /** Done, or it had been done already. */
  | { kind: 'ok' }
  /** The order is cancelled there; the platform's reason, as a code of ours. */
  | { kind: 'cancelled'; reasonCode: string | null }
  /** Somebody dealt with it on the platform's own screen. */
  | { kind: 'elsewhere' }
  /** Not now. */
  | { kind: 'retry'; code: string }
  /** Never: the same message again would get the same answer. */
  | { kind: 'refused'; code: string };

export type StageNews = 'prepared' | 'picked_up' | 'delivered';

export interface PlatformClient {
  /** `again` = an earlier attempt may have arrived although its answer did not. */
  accept(order: PlatformOrderWork, again: boolean): Promise<PlatformAnswer>;
  reject(order: PlatformOrderWork, again: boolean): Promise<PlatformAnswer>;
  cancel(order: PlatformOrderWork): Promise<PlatformAnswer>;
  advance(order: PlatformOrderWork, to: StageNews): Promise<PlatformAnswer>;
  /** Is the announced cancellation real? `ok` = the order is alive. */
  checkCancelled(order: PlatformOrderWork): Promise<PlatformAnswer>;
}

/** 4xx that will not change by waiting. 401 and 429 may: a new key, a quieter minute. */
export function answerForStatus(status: number): PlatformAnswer {
  if (status >= 200 && status < 300) return { kind: 'ok' };
  const code = `HTTP_${String(status)}`;
  return [400, 403, 404, 410, 422].includes(status) ? { kind: 'refused', code } : { kind: 'retry', code };
}
