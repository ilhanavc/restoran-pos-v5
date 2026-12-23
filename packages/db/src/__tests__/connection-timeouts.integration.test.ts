import { expect, it } from 'vitest';
import { createPool } from '../connection';

const DB_URL = process.env['DATABASE_URL'];

/** Audit N-89 — a stuck query must end on the server, not only in the browser. */
it.skipIf(DB_URL === undefined || DB_URL === '')(
  'the pool cancels a query that runs past the limit and keeps working',
  async () => {
    const pool = createPool({ connectionString: DB_URL ?? '', max: 1, statementTimeoutMillis: 200 });
    try {
      await expect(pool.query('select pg_sleep(5)')).rejects.toThrow(/statement timeout/);
      expect((await pool.query('select 1 as ok')).rows).toEqual([{ ok: 1 }]);
    } finally {
      await pool.end();
    }
  },
);
