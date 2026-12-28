import { RepositoryError, describePgError } from '@restoran-pos/db';

/** What went wrong, without what it went wrong with. */
export const describeError = (err: unknown): object =>
  describePgError(err) ??
  (err instanceof RepositoryError
    ? { name: err.name, key: err.messageKey ?? err.cause }
    : { name: err instanceof Error ? err.name : 'unknown', stack: err instanceof Error ? err.stack?.split('\n').slice(1, 4) : undefined });
