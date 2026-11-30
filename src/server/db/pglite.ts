import { PGlite, type PGliteInterface } from '@electric-sql/pglite';
import type { Db, Queryable } from './types.js';

/**
 * Wraps an in-process PGlite instance. Used by the tests and by the local demo
 * when no `DATABASE_URL` is set. PGlite is a single connection that serialises
 * queries, so it checks SQL semantics but not true cross-session contention.
 */
export function pgliteDb(pg: PGliteInterface): Db {
  const wrap = (q: Pick<PGliteInterface, 'query'>): Queryable => ({
    async query<T>(text: string, values?: unknown[]) {
      const result = await q.query<T>(text, values);
      return { rows: result.rows };
    },
  });
  return {
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrap(tx))),
    close: () => pg.close(),
  };
}

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const pg = dataDir === undefined ? await PGlite.create() : await PGlite.create(dataDir);
  return pgliteDb(pg);
}
