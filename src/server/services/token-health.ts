import {
  PROVIDERS,
  type ProviderHealthSummary,
  type TokenHealthEntry,
  type TokenHealthReport,
  type TokenHealthState,
} from '../../shared/types.js';
import type { Queryable } from '../db/types.js';
import { redactNullable } from '../redaction.js';
import type { ConnectionRow } from './customers.js';

const DAY_MS = 86_400_000;

/** Lower sorts first: the most urgent problems lead the list. */
const SEVERITY: Record<TokenHealthState, number> = {
  refresh_failed: 0,
  expired: 1,
  expiring: 2,
  revoked: 3,
  healthy: 4,
};

/**
 * Classifies one connection. Status wins over expiry: a connection whose
 * refresh is failing is broken now even if its current token has days left.
 * A token with no expiry (some providers issue non-expiring tokens) is healthy.
 */
export function classifyConnection(
  connection: Pick<ConnectionRow, 'status' | 'token_expires_at'>,
  now: Date,
  withinDays: number,
): TokenHealthState {
  if (connection.status === 'revoked') return 'revoked';
  if (connection.status === 'refresh_failed') return 'refresh_failed';
  if (connection.token_expires_at === null) return 'healthy';
  const expiresAt = new Date(connection.token_expires_at).getTime();
  if (expiresAt <= now.getTime()) return 'expired';
  if (expiresAt <= now.getTime() + withinDays * DAY_MS) return 'expiring';
  return 'healthy';
}

export async function getTokenHealth(
  db: Queryable,
  now: Date,
  withinDays: number,
): Promise<TokenHealthReport> {
  const { rows } = await db.query<ConnectionRow & { customer_name: string }>(
    `SELECT k.*, c.name AS customer_name
     FROM connections k JOIN customers c ON c.id = k.customer_id`,
  );

  const summary = new Map<string, ProviderHealthSummary>(
    PROVIDERS.map((provider) => [
      provider,
      { provider, total: 0, healthy: 0, expiring: 0, expired: 0, refreshFailed: 0, revoked: 0 },
    ]),
  );
  const atRisk: TokenHealthEntry[] = [];

  for (const row of rows) {
    const state = classifyConnection(row, now, withinDays);
    let bucket = summary.get(row.provider);
    if (!bucket) {
      bucket = {
        provider: row.provider,
        total: 0,
        healthy: 0,
        expiring: 0,
        expired: 0,
        refreshFailed: 0,
        revoked: 0,
      };
      summary.set(row.provider, bucket);
    }
    bucket.total += 1;
    if (state === 'refresh_failed') bucket.refreshFailed += 1;
    else bucket[state] += 1;

    // Revoked connections are counted but not listed: nothing to fix until
    // the customer reinstalls.
    if (state !== 'healthy' && state !== 'revoked') {
      atRisk.push({
        connectionId: row.id,
        customerId: row.customer_id,
        customerName: row.customer_name,
        provider: row.provider,
        state,
        tokenExpiresAt: row.token_expires_at ? new Date(row.token_expires_at).toISOString() : null,
        lastRefreshError: redactNullable(row.last_refresh_error),
      });
    }
  }

  atRisk.sort(
    (a, b) =>
      SEVERITY[a.state] - SEVERITY[b.state] ||
      (a.tokenExpiresAt ?? '').localeCompare(b.tokenExpiresAt ?? '') ||
      a.connectionId.localeCompare(b.connectionId),
  );

  return {
    withinDays,
    generatedAt: now.toISOString(),
    atRisk,
    summary: [...summary.values()].filter((s) => s.total > 0),
  };
}
