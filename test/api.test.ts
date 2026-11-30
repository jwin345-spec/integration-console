import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '../src/server/app.js';
import { DEMO_WEBHOOK_SECRETS } from '../src/server/config.js';
import { seedDemo } from '../src/server/seed/demo.js';
import { signPayload } from '../src/server/services/signature.js';
import type {
  AuditEntry,
  DeliveryDetail,
  ReplayResult,
  TimelinePage,
} from '../src/shared/types.js';
import { bearer, createTestApp, type TestContext, WEBHOOK_SECRET } from './helpers/app.js';
import { count, createTestDb, insertDelivery } from './helpers/db.js';

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

const audit = async (action?: string) =>
  (
    await ctx.app.inject({
      method: 'GET',
      url: `/api/audit${action ? `?action=${action}` : ''}`,
      headers: bearer(ctx.tokens.admin),
    })
  ).json<AuditEntry[]>();

describe('authentication', () => {
  it('rejects requests without a valid session', async () => {
    const none = await ctx.app.inject({ method: 'GET', url: '/api/customers' });
    expect(none.statusCode).toBe(401);
    const forged = await ctx.app.inject({
      method: 'GET',
      url: '/api/customers',
      headers: bearer('eyJzdWIiOiJ1c3JfYSJ9.bogus'),
    });
    expect(forged.statusCode).toBe(401);
  });

  it('sets an HttpOnly cookie on login and accepts it on later requests', async () => {
    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/session',
      payload: { username: 'sam' },
    });
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toMatch(/^ic_session=.+; Path=\/; HttpOnly; SameSite=Strict/);
    const cookie = setCookie.split(';')[0]!;
    const me = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.json()).toMatchObject({ username: 'sam', role: 'support' });
  });

  it('requires the CSRF header for cookie-authenticated mutations, not for bearer tokens', async () => {
    await insertDelivery(ctx.db, { id: 'dlv_1' });
    const cookie = `ic_session=${ctx.tokens.support}`;
    const noHeader = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      headers: { cookie },
    });
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json()).toMatchObject({ error: 'csrf' });
    const withHeader = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      headers: { cookie, [CSRF_HEADER]: '1' },
    });
    expect(withHeader.statusCode).toBe(200);
  });

  it('applies a role change immediately, without a new token', async () => {
    await ctx.db.query(`UPDATE users SET role = 'viewer' WHERE id = 'usr_s'`);
    await insertDelivery(ctx.db, { id: 'dlv_1' });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      headers: bearer(ctx.tokens.support),
    });
    expect(res.statusCode).toBe(403);
    await ctx.db.query(`UPDATE users SET disabled = true WHERE id = 'usr_s'`);
    const me = await ctx.app.inject({
      method: 'GET',
      url: '/api/me',
      headers: bearer(ctx.tokens.support),
    });
    expect(me.statusCode).toBe(401);
  });
});

describe('RBAC over HTTP', () => {
  const routes = [
    {
      name: 'read timeline',
      method: 'GET',
      url: '/api/customers/cus_1/timeline',
      allowed: ['viewer', 'support', 'admin'],
    },
    { name: 'read audit', method: 'GET', url: '/api/audit', allowed: ['support', 'admin'] },
    {
      name: 'replay',
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      allowed: ['support', 'admin'],
    },
    {
      name: 'reveal',
      method: 'POST',
      url: '/api/deliveries/dlv_1/reveal',
      payload: { reason: 'ticket 42' },
      allowed: ['admin'],
    },
    {
      name: 'settings',
      method: 'PATCH',
      url: '/api/settings',
      payload: { tokenHealthWindowDays: 14 },
      allowed: ['admin'],
    },
  ] as const;

  for (const route of routes) {
    for (const role of ['viewer', 'support', 'admin'] as const) {
      const allowed = (route.allowed as readonly string[]).includes(role);
      it(`${role} ${allowed ? 'may' : 'may not'} ${route.name}`, async () => {
        await insertDelivery(ctx.db, { id: 'dlv_1' });
        const res = await ctx.app.inject({
          method: route.method,
          url: route.url,
          headers: bearer(ctx.tokens[role]),
          ...('payload' in route ? { payload: route.payload } : {}),
        });
        if (allowed) expect(res.statusCode).toBeLessThan(400);
        else expect(res.statusCode).toBe(403);
      });
    }
  }

  it('audits refused mutations', async () => {
    await insertDelivery(ctx.db, { id: 'dlv_1' });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      headers: bearer(ctx.tokens.viewer),
    });
    const [entry] = await audit('delivery.replay');
    expect(entry).toMatchObject({
      actorId: 'usr_v',
      actorRole: 'viewer',
      outcome: 'forbidden',
      targetId: 'dlv_1',
    });
  });
});

describe('replay endpoint', () => {
  it('replays once, then answers 409 already_processed, auditing both', async () => {
    await insertDelivery(ctx.db, { id: 'dlv_1', attempts: 1 });
    const replay = () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/deliveries/dlv_1/replay',
        headers: bearer(ctx.tokens.support),
      });

    const first = await replay();
    expect(first.statusCode).toBe(200);
    expect(first.json<ReplayResult>()).toEqual({ outcome: 'processed', attemptNo: 2, error: null });
    const second = await replay();
    expect(second.statusCode).toBe(409);
    expect(second.json<ReplayResult>().outcome).toBe('already_processed');

    const entries = await audit('delivery.replay');
    expect(entries.map((e) => e.outcome)).toEqual(['already_processed', 'processed']);
    expect(entries[1]).toMatchObject({
      actorId: 'usr_s',
      targetType: 'webhook_delivery',
      details: { attemptNo: 2 },
    });
  });

  it('handles a burst of concurrent HTTP replays with a single processing', async () => {
    await insertDelivery(ctx.db, { id: 'dlv_1' });
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/deliveries/dlv_1/replay',
          headers: bearer(ctx.tokens.support),
        }),
      ),
    );
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(4);
    expect(await count(ctx.db, 'SELECT count(*) AS n FROM sync_jobs')).toBe(1);
    expect(await audit('delivery.replay')).toHaveLength(5);
  });

  it('returns 404 for an unknown delivery and 409 when replay is disabled', async () => {
    const missing = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_x/replay',
      headers: bearer(ctx.tokens.support),
    });
    expect(missing.statusCode).toBe(404);

    await ctx.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: bearer(ctx.tokens.admin),
      payload: { replayEnabled: false },
    });
    await insertDelivery(ctx.db, { id: 'dlv_1' });
    const disabled = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/replay',
      headers: bearer(ctx.tokens.support),
    });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json<ReplayResult>().outcome).toBe('replay_disabled');
  });
});

describe('redaction and reveal', () => {
  beforeEach(async () => {
    await insertDelivery(ctx.db, {
      id: 'dlv_1',
      headers: { authorization: 'Bearer abcdefghijklmnop' },
      payload: { id: 'evt', data: { object: { email: 'kim@acme.example', api_key: 'k-123' } } },
      lastError: 'rejected for kim@acme.example',
    });
  });

  it('masks payloads, headers and errors by default', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/deliveries/dlv_1',
      headers: bearer(ctx.tokens.admin),
    });
    const body = res.json<DeliveryDetail>();
    expect(body.headers).toEqual({ authorization: '[REDACTED]' });
    expect(body.payload).toEqual({
      id: 'evt',
      data: { object: { email: 'k***@acme.example', api_key: '[REDACTED]' } },
    });
    expect(body.lastError).toBe('rejected for k***@acme.example');
    expect(body.redactedPaths).toEqual([
      '$headers.authorization',
      '$payload.data.object.email',
      '$payload.data.object.api_key',
    ]);
    expect(res.body).not.toContain('kim@acme.example');
  });

  it('lets an admin reveal with a reason, and audits it', async () => {
    const noReason = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/reveal',
      headers: bearer(ctx.tokens.admin),
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/deliveries/dlv_1/reveal',
      headers: bearer(ctx.tokens.admin),
      payload: { reason: 'Ticket 4411: customer asked' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<DeliveryDetail>();
    expect(body.payload).toEqual({
      id: 'evt',
      data: { object: { email: 'kim@acme.example', api_key: 'k-123' } },
    });
    expect(body.redactedPaths).toEqual([]);
    const [entry] = await audit('payload.reveal');
    expect(entry).toMatchObject({
      actorId: 'usr_a',
      outcome: 'ok',
      targetId: 'dlv_1',
      details: { reason: 'Ticket 4411: customer asked' },
    });
  });
});

describe('settings and audit log', () => {
  it('records before and after values for settings changes and validates input', async () => {
    const bad = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: bearer(ctx.tokens.admin),
      payload: { tokenHealthWindowDays: 0, unknownKey: true },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: bearer(ctx.tokens.admin),
      payload: { tokenHealthWindowDays: 14 },
    });
    expect(ok.json()).toMatchObject({ tokenHealthWindowDays: 14, replayEnabled: true });
    const [entry] = await audit('settings.update');
    expect(entry?.details).toMatchObject({
      before: { tokenHealthWindowDays: 7 },
      after: { tokenHealthWindowDays: 14 },
    });
  });

  it('is append-only at the database level', async () => {
    await expect(ctx.db.query(`UPDATE audit_log SET outcome = 'edited'`)).rejects.toThrow(
      /append-only/,
    );
    await expect(ctx.db.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    await expect(ctx.db.query('TRUNCATE audit_log')).rejects.toThrow(/append-only/);
    expect(
      await count(ctx.db, `SELECT count(*) AS n FROM audit_log WHERE action = 'session.login'`),
    ).toBe(3);
  });
});

describe('webhook intake', () => {
  const event = {
    id: 'evt_live_1',
    type: 'invoice.paid',
    account: 'acct_con_1',
    data: { object: { id: 'in_9', object: 'invoice' } },
  };
  const send = (body: string, signature?: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        ...(signature ? { 'x-console-signature': signature } : {}),
      },
      payload: body,
    });

  it('verifies, stores and processes a signed delivery through the same processor', async () => {
    const body = JSON.stringify(event);
    const res = await send(body, signPayload(body, WEBHOOK_SECRET, ctx.clock()));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ signatureStatus: 'valid', outcome: 'processed' });

    // The provider retries the same event: stored, but deduped by event id.
    const retry = await send(body, signPayload(body, WEBHOOK_SECRET, ctx.clock()));
    expect(retry.json()).toMatchObject({ outcome: 'duplicate' });
    expect(await count(ctx.db, 'SELECT count(*) AS n FROM sync_jobs')).toBe(1);
    expect(await count(ctx.db, 'SELECT count(*) AS n FROM webhook_deliveries')).toBe(2);
  });

  it('stores but rejects bad, stale and missing signatures', async () => {
    const body = JSON.stringify(event);
    const wrongSecret = await send(body, signPayload(body, 'other-secret', ctx.clock()));
    const stale = await send(
      body,
      signPayload(body, WEBHOOK_SECRET, new Date(ctx.clock().getTime() - 600_000)),
    );
    const tampered = await send(
      body.replace('in_9', 'in_8'),
      signPayload(body, WEBHOOK_SECRET, ctx.clock()),
    );
    const missing = await send(body);

    for (const res of [wrongSecret, stale, tampered, missing]) expect(res.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ signatureStatus: 'missing' });
    expect(
      await count(
        ctx.db,
        `SELECT count(*) AS n FROM webhook_deliveries WHERE processing_status = 'rejected'`,
      ),
    ).toBe(4);
    expect(await count(ctx.db, 'SELECT count(*) AS n FROM processed_events')).toBe(0);
  });

  it('rejects malformed events and unknown accounts', async () => {
    expect((await send('{not json', 't=1,v1=00')).statusCode).toBe(400);
    expect((await send(JSON.stringify({ id: 'x' }), 't=1,v1=00')).statusCode).toBe(400);
    const unknown = JSON.stringify({ ...event, account: 'acct_nobody' });
    const res = await send(unknown, signPayload(unknown, WEBHOOK_SECRET, ctx.clock()));
    expect(res.statusCode).toBe(422);
  });
});

describe('customers, timeline and token health over HTTP', () => {
  it('searches customers, validates timeline queries and pages through results', async () => {
    const search = await ctx.app.inject({
      method: 'GET',
      url: '/api/customers?q=acme',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(search.json()).toEqual([expect.objectContaining({ id: 'cus_1' })]);
    const byAccount = await ctx.app.inject({
      method: 'GET',
      url: '/api/customers?q=acct_con_1',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(byAccount.json()).toHaveLength(1);
    const wildcard = await ctx.app.inject({
      method: 'GET',
      url: '/api/customers?q=%25',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(wildcard.json()).toEqual([]);

    const bad = await ctx.app.inject({
      method: 'GET',
      url: '/api/customers/cus_1/timeline?status=broken',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(bad.statusCode).toBe(400);

    for (let i = 0; i < 3; i += 1) {
      await insertDelivery(ctx.db, {
        id: `dlv_${i}`,
        receivedAt: new Date(Date.UTC(2026, 10, 20, 9, i)),
      });
    }
    const page1 = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/customers/cus_1/timeline?limit=2&status=failed&provider=stripe',
        headers: bearer(ctx.tokens.viewer),
      })
    ).json<TimelinePage>();
    expect(page1.items.map((i) => i.id)).toEqual(['dlv_2', 'dlv_1']);
    const page2 = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/customers/cus_1/timeline?limit=2&status=failed&provider=stripe&cursor=${page1.nextCursor}`,
        headers: bearer(ctx.tokens.viewer),
      })
    ).json<TimelinePage>();
    expect(page2).toEqual({ items: [expect.objectContaining({ id: 'dlv_0' })], nextCursor: null });
  });

  it('serves token health with the configured default window', async () => {
    await ctx.db.query(`UPDATE connections SET token_expires_at = $1`, [
      new Date(ctx.clock().getTime() + 10 * 86_400_000),
    ]);
    const def = await ctx.app.inject({
      method: 'GET',
      url: '/api/token-health',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(def.json()).toMatchObject({ withinDays: 7, atRisk: [] });
    const wide = await ctx.app.inject({
      method: 'GET',
      url: '/api/token-health?withinDays=30',
      headers: bearer(ctx.tokens.viewer),
    });
    expect(wide.json()).toMatchObject({ atRisk: [expect.objectContaining({ state: 'expiring' })] });
  });
});

describe('demo seed', () => {
  it('loads consistent data the processor can replay', async () => {
    const db = await createTestDb();
    const summary = await seedDemo(db, {
      now: new Date('2026-11-20T12:00:00Z'),
      webhookSecrets: DEMO_WEBHOOK_SECRETS,
    });
    expect(summary.customers).toBe(8);
    expect(summary.deliveries).toBeGreaterThan(50);
    // Every processed delivery has its idempotency record; failed ones do not.
    expect(
      await count(
        db,
        `SELECT count(*) AS n FROM webhook_deliveries d
         WHERE d.processing_status = 'processed'
           AND NOT EXISTS (SELECT 1 FROM processed_events p WHERE p.delivery_id = d.id)`,
      ),
    ).toBe(0);
    expect(
      await count(
        db,
        `SELECT count(*) AS n FROM webhook_deliveries WHERE processing_status = 'failed'`,
      ),
    ).toBeGreaterThan(0);
    await db.close();
  });
});
