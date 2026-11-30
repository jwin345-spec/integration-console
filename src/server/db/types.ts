/** The minimal query surface every store function needs. */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * A database handle: plain queries plus a transaction scope. Both the
 * `pg.Pool` adapter and the PGlite adapter implement it, so every service runs
 * the same SQL in production and in tests.
 */
export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
