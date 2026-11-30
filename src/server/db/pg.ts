import pg from 'pg';
import type { Db } from './types.js';

/** A `pg.Pool`-backed handle. Transactions check out one client for their duration. */
export function pgPoolDb(pool: pg.Pool): Db {
  return {
    async query<T>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return { rows: result.rows as T[] };
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const value = await fn({
          async query<T>(text: string, values?: unknown[]) {
            const result = await client.query(text, values);
            return { rows: result.rows as T[] };
          },
        });
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export function createPgDb(connectionString: string): Db {
  return pgPoolDb(new pg.Pool({ connectionString, max: 10 }));
}
