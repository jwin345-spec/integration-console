import { describe, expect, it } from 'vitest';
import { classifyConnection, getTokenHealth } from '../src/server/services/token-health.js';
import { createTestDb, insertConnection, insertCustomer } from './helpers/db.js';

const now = new Date('2026-11-20T12:00:00Z');
const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000);

describe('classifyConnection', () => {
  it.each([
    [{ status: 'active', token_expires_at: null }, 'healthy'],
    [{ status: 'active', token_expires_at: inDays(30) }, 'healthy'],
    [{ status: 'active', token_expires_at: inDays(7) }, 'expiring'],
    [{ status: 'active', token_expires_at: inDays(0.01) }, 'expiring'],
    [{ status: 'active', token_expires_at: now }, 'expired'],
    [{ status: 'active', token_expires_at: inDays(-3) }, 'expired'],
    [{ status: 'refresh_failed', token_expires_at: inDays(30) }, 'refresh_failed'],
    [{ status: 'revoked', token_expires_at: inDays(-3) }, 'revoked'],
  ] as const)('%o is %s within a 7 day window', (connection, expected) => {
    expect(classifyConnection(connection, now, 7)).toBe(expected);
  });
});

describe('getTokenHealth', () => {
  it('lists at-risk connections by urgency and summarises per provider', async () => {
    const db = await createTestDb();
    await insertCustomer(db, 'cus_1', 'Alpha');
    await insertCustomer(db, 'cus_2', 'Beta');
    await insertConnection(db, { id: 'c_ok', provider: 'stripe', tokenExpiresAt: inDays(40) });
    await insertConnection(db, { id: 'c_soon', provider: 'stripe', tokenExpiresAt: inDays(5) });
    await insertConnection(db, {
      id: 'c_sooner',
      provider: 'hubspot',
      customerId: 'cus_2',
      tokenExpiresAt: inDays(1),
    });
    await insertConnection(db, { id: 'c_dead', provider: 'hubspot', tokenExpiresAt: inDays(-1) });
    await insertConnection(db, {
      id: 'c_fail',
      provider: 'hubspot',
      customerId: 'cus_2',
      status: 'refresh_failed',
      lastRefreshError: 'invalid_grant for admin@beta.example',
    });
    await insertConnection(db, { id: 'c_gone', provider: 'slack', status: 'revoked' });

    const report = await getTokenHealth(db, now, 7);

    expect(report.atRisk.map((e) => [e.connectionId, e.state])).toEqual([
      ['c_fail', 'refresh_failed'],
      ['c_dead', 'expired'],
      ['c_sooner', 'expiring'],
      ['c_soon', 'expiring'],
    ]);
    expect(report.atRisk[0]?.lastRefreshError).toBe('invalid_grant for a***@beta.example');
    expect(report.atRisk.find((e) => e.connectionId === 'c_sooner')?.customerName).toBe('Beta');
    expect(report.summary).toEqual([
      {
        provider: 'stripe',
        total: 2,
        healthy: 1,
        expiring: 1,
        expired: 0,
        refreshFailed: 0,
        revoked: 0,
      },
      {
        provider: 'hubspot',
        total: 3,
        healthy: 0,
        expiring: 1,
        expired: 1,
        refreshFailed: 1,
        revoked: 0,
      },
      {
        provider: 'slack',
        total: 1,
        healthy: 0,
        expiring: 0,
        expired: 0,
        refreshFailed: 0,
        revoked: 1,
      },
    ]);

    // A narrower window drops the 5-day expiry from the list.
    const narrow = await getTokenHealth(db, now, 2);
    expect(narrow.atRisk.map((e) => e.connectionId)).not.toContain('c_soon');
    await db.close();
  });
});
