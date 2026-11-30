import { PGlite } from '@electric-sql/pglite';
import { pgliteDb } from '../../src/server/db/pglite.js';
import { migrate } from '../../src/server/db/schema.js';
import type { Db, Queryable } from '../../src/server/db/types.js';
import type { Provider } from '../../src/shared/types.js';

let template: Promise<PGlite> | undefined;

/**
 * A fresh, migrated database per test. Booting PGlite takes a couple of
 * seconds on some machines, so each worker migrates one template and clones it.
 */
export async function createTestDb(): Promise<Db> {
  template ??= (async () => {
    const pg = await PGlite.create();
    await migrate(pgliteDb(pg));
    return pg;
  })();
  return pgliteDb(await (await template).clone());
}

/** A clock the test moves by hand. */
export function manualClock(start = '2026-11-20T12:00:00.000Z') {
  let current = new Date(start).getTime();
  const clock = () => new Date(current);
  return Object.assign(clock, {
    advance(ms: number) {
      current += ms;
    },
    set(iso: string) {
      current = new Date(iso).getTime();
    },
  });
}

export const USERS = {
  viewer: { id: 'usr_v', username: 'vera', role: 'viewer' },
  support: { id: 'usr_s', username: 'sam', role: 'support' },
  admin: { id: 'usr_a', username: 'ada', role: 'admin' },
} as const;

export async function insertUsers(db: Queryable): Promise<void> {
  for (const u of Object.values(USERS)) {
    await db.query('INSERT INTO users (id, username, display_name, role) VALUES ($1, $2, $3, $4)', [
      u.id,
      u.username,
      u.username,
      u.role,
    ]);
  }
}

export async function insertCustomer(
  db: Queryable,
  id = 'cus_1',
  name = 'Acme Test Co',
): Promise<void> {
  await db.query('INSERT INTO customers (id, name, slug, plan) VALUES ($1, $2, $3, $4)', [
    id,
    name,
    id.replace('_', '-'),
    'growth',
  ]);
}

export interface ConnectionFixture {
  id?: string;
  customerId?: string;
  provider?: Provider;
  account?: string;
  status?: 'active' | 'refresh_failed' | 'revoked';
  tokenExpiresAt?: Date | null;
  lastRefreshError?: string | null;
}

export async function insertConnection(db: Queryable, f: ConnectionFixture = {}): Promise<string> {
  const id = f.id ?? 'con_1';
  await db.query(
    `INSERT INTO connections (id, customer_id, provider, external_account_id, status, token_expires_at, last_refresh_error)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      f.customerId ?? 'cus_1',
      f.provider ?? 'stripe',
      f.account ?? `acct_${id}`,
      f.status ?? 'active',
      f.tokenExpiresAt ?? null,
      f.lastRefreshError ?? null,
    ],
  );
  return id;
}

export interface DeliveryFixture {
  id: string;
  customerId?: string;
  connectionId?: string;
  provider?: Provider;
  eventId?: string;
  eventType?: string;
  payload?: unknown;
  headers?: unknown;
  signature?: 'valid' | 'invalid' | 'missing';
  status?: string;
  attempts?: number;
  lastError?: string | null;
  receivedAt?: Date;
  claimedUntil?: Date | null;
}

export async function insertDelivery(db: Queryable, f: DeliveryFixture): Promise<string> {
  const eventId = f.eventId ?? `evt_${f.id}`;
  await db.query(
    `INSERT INTO webhook_deliveries (id, customer_id, connection_id, provider, provider_event_id, event_type,
       headers, payload, signature_status, processing_status, attempts, last_error, received_at, claimed_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14)`,
    [
      f.id,
      f.customerId ?? 'cus_1',
      f.connectionId ?? 'con_1',
      f.provider ?? 'stripe',
      eventId,
      f.eventType ?? 'invoice.paid',
      JSON.stringify(f.headers ?? {}),
      JSON.stringify(
        f.payload ?? {
          id: eventId,
          type: f.eventType ?? 'invoice.paid',
          account: 'acct_con_1',
          data: { object: { id: 'in_1', object: 'invoice', email: 'billing@acme.example' } },
        },
      ),
      f.signature ?? 'valid',
      f.status ?? 'failed',
      f.attempts ?? 1,
      f.lastError ?? (f.status === 'failed' || f.status === undefined ? 'Timed out' : null),
      f.receivedAt ?? new Date('2026-11-20T10:00:00.000Z'),
      f.claimedUntil ?? null,
    ],
  );
  return f.id;
}

export async function insertApiCall(
  db: Queryable,
  f: {
    id: string;
    at: Date;
    status?: number | null;
    error?: string | null;
    provider?: Provider;
    url?: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO api_calls (id, customer_id, connection_id, provider, method, url, status_code, duration_ms, error, occurred_at)
     VALUES ($1, 'cus_1', 'con_1', $2, 'GET', $3, $4, 120, $5, $6)`,
    [
      f.id,
      f.provider ?? 'stripe',
      f.url ?? 'https://api.test/v1/things',
      f.status === undefined ? 200 : f.status,
      f.error ?? null,
      f.at,
    ],
  );
}

export async function insertSyncJob(
  db: Queryable,
  f: { id: string; at: Date; status?: string; provider?: Provider; error?: string | null },
): Promise<void> {
  await db.query(
    `INSERT INTO sync_jobs (id, customer_id, connection_id, provider, kind, status, records_processed, error, created_at)
     VALUES ($1, 'cus_1', 'con_1', $2, 'incremental', $3, 10, $4, $5)`,
    [f.id, f.provider ?? 'stripe', f.status ?? 'succeeded', f.error ?? null, f.at],
  );
}

export async function count(db: Queryable, sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await db.query<{ n: number | string }>(sql, values);
  return Number(rows[0]?.n ?? 0);
}
