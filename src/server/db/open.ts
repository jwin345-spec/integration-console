import { mkdirSync } from 'node:fs';
import { createPgDb } from './pg.js';
import { createPgliteDb } from './pglite.js';
import type { Db } from './types.js';

/** PostgreSQL when `DATABASE_URL` is set, otherwise an on-disk PGlite database. */
export async function openDb(databaseUrl: string | undefined, pgliteDir: string): Promise<Db> {
  if (databaseUrl) return createPgDb(databaseUrl);
  mkdirSync(pgliteDir, { recursive: true });
  return createPgliteDb(pgliteDir);
}
