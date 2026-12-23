import type { z, ZodTypeAny } from 'zod';

/**
 * The server built an answer that breaks its own contract (audit N-115). Its own
 * type so the error layer answers 500 and raises the alarm: a bare ZodError there
 * means "bad request" and would blame the person who asked.
 * Carries field paths only, never values.
 */
export class ResponseContractError extends Error {
  constructor(paths: readonly string[]) {
    super(`response does not match its schema: ${paths.join(', ')}`);
    this.name = 'ResponseContractError';
  }
}

/** `schema.parse` for what WE send out. */
export function parseResponse<S extends ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (result.success) return result.data as z.output<S>;
  throw new ResponseContractError(result.error.issues.map((i) => i.path.join('.') || '_'));
}
