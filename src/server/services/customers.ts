import type { Connection, Customer, CustomerDetail, Provider } from '../../shared/types.js';
import type { Queryable } from '../db/types.js';
import { redactNullable } from '../redaction.js';

interface CustomerRow {
  id: string;
  name: string;
  slug: string;
  plan: string;
  created_at: Date;
}

export interface ConnectionRow {
  id: string;
  customer_id: string;
  provider: Provider;
  external_account_id: string;
  status: Connection['status'];
  scopes: string[];
  token_expires_at: Date | null;
  last_refresh_at: Date | null;
  last_refresh_error: string | null;
}

export const iso = (d: Date | string | null): string | null =>
  d === null ? null : new Date(d).toISOString();

const toCustomer = (r: CustomerRow): Customer => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  plan: r.plan,
  createdAt: new Date(r.created_at).toISOString(),
});

export const toConnection = (r: ConnectionRow): Connection => ({
  id: r.id,
  customerId: r.customer_id,
  provider: r.provider,
  externalAccountId: r.external_account_id,
  status: r.status,
  scopes: r.scopes,
  tokenExpiresAt: iso(r.token_expires_at),
  lastRefreshAt: iso(r.last_refresh_at),
  lastRefreshError: redactNullable(r.last_refresh_error),
});

/** Escapes LIKE wildcards so a search for `50%` matches literally. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
}

/**
 * Finds customers by name, slug, id, or the provider-side account id support
 * usually has in hand ("acct_..." from a provider dashboard).
 */
export async function searchCustomers(db: Queryable, q: string, limit = 20): Promise<Customer[]> {
  const term = q.trim();
  const { rows } = await db.query<CustomerRow>(
    `SELECT c.* FROM customers c
     WHERE $1 = ''
        OR c.name ILIKE $2 OR c.slug ILIKE $2 OR c.id = $1
        OR EXISTS (SELECT 1 FROM connections k
                   WHERE k.customer_id = c.id AND k.external_account_id = $1)
     ORDER BY c.name ASC
     LIMIT $3`,
    [term, likePattern(term), limit],
  );
  return rows.map(toCustomer);
}

export async function getCustomer(db: Queryable, id: string): Promise<CustomerDetail | null> {
  const { rows } = await db.query<CustomerRow>('SELECT * FROM customers WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) return null;
  const connections = await db.query<ConnectionRow>(
    'SELECT * FROM connections WHERE customer_id = $1 ORDER BY provider ASC',
    [id],
  );
  return { ...toCustomer(row), connections: connections.rows.map(toConnection) };
}
