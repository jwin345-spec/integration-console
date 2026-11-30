import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/server/db/types.js';
import {
  defaultHandler,
  type EventHandler,
  HandlerError,
} from '../src/server/services/handlers.js';
import { DeliveryProcessor } from '../src/server/services/processor.js';
import {
  count,
  createTestDb,
  insertConnection,
  insertCustomer,
  insertDelivery,
  manualClock,
} from './helpers/db.js';

let db: Db;
let clock: ReturnType<typeof manualClock>;

beforeEach(async () => {
  db = await createTestDb();
  clock = manualClock();
  await insertCustomer(db);
  await insertConnection(db, { account: 'acct_con_1' });
});

afterEach(async () => {
  await db.close();
});

const syncJobs = () => count(db, 'SELECT count(*) AS n FROM sync_jobs');
const attempts = (id: string) =>
  count(db, 'SELECT count(*) AS n FROM delivery_attempts WHERE delivery_id = $1', [id]);
const status = async (id: string) =>
  (
    await db.query<{ processing_status: string; attempts: number; last_error: string | null }>(
      'SELECT processing_status, attempts, last_error FROM webhook_deliveries WHERE id = $1',
      [id],
    )
  ).rows[0];

describe('DeliveryProcessor', () => {
  it('processes a failed delivery, records the attempt and runs the handler once', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed', attempts: 1 });
    const processor = new DeliveryProcessor({ db, clock });

    const result = await processor.process('dlv_1', { trigger: 'replay', actorId: 'usr_s' });

    expect(result).toEqual({ outcome: 'processed', attemptNo: 2, error: null });
    expect(await status('dlv_1')).toEqual({
      processing_status: 'processed',
      attempts: 2,
      last_error: null,
    });
    expect(await syncJobs()).toBe(1);
    const { rows } = await db.query<{ trigger: string; actor_id: string; outcome: string }>(
      'SELECT trigger, actor_id, outcome FROM delivery_attempts WHERE delivery_id = $1',
      ['dlv_1'],
    );
    expect(rows).toEqual([{ trigger: 'replay', actor_id: 'usr_s', outcome: 'processed' }]);
  });

  it('lets exactly one of many concurrent replays process (double-click safe)', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed', attempts: 1 });
    let handlerRuns = 0;
    const handler: EventHandler = async (ctx) => {
      handlerRuns += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await defaultHandler(ctx);
    };
    const processor = new DeliveryProcessor({ db, clock, handler });

    const results = await Promise.all(
      Array.from({ length: 6 }, () => processor.process('dlv_1', { trigger: 'replay' })),
    );

    const outcomes = results.map((r) => r.outcome).sort();
    expect(outcomes.filter((o) => o === 'processed')).toHaveLength(1);
    expect(
      outcomes.every((o) => o === 'processed' || o === 'in_progress' || o === 'already_processed'),
    ).toBe(true);
    expect(handlerRuns).toBe(1);
    expect(await syncJobs()).toBe(1);
    expect(await attempts('dlv_1')).toBe(1);
    expect((await status('dlv_1'))?.attempts).toBe(2);
  });

  it('refuses to reprocess a delivery that already succeeded', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed' });
    const processor = new DeliveryProcessor({ db, clock });
    await processor.process('dlv_1', { trigger: 'replay' });
    const again = await processor.process('dlv_1', { trigger: 'replay' });
    expect(again).toEqual({ outcome: 'already_processed', attemptNo: null, error: null });
    expect(await syncJobs()).toBe(1);
  });

  it('dedupes by provider event id across separate deliveries of the same event', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'received', attempts: 0, eventId: 'evt_same' });
    await insertDelivery(db, { id: 'dlv_2', status: 'received', attempts: 0, eventId: 'evt_same' });
    const processor = new DeliveryProcessor({ db, clock });

    const [a, b] = await Promise.all([
      processor.process('dlv_1', { trigger: 'webhook' }),
      processor.process('dlv_2', { trigger: 'webhook' }),
    ]);

    expect([a.outcome, b.outcome].sort()).toEqual(['duplicate', 'processed']);
    expect(await syncJobs()).toBe(1);
    expect(await count(db, 'SELECT count(*) AS n FROM processed_events')).toBe(1);
  });

  it('marks the delivery failed and rolls back the idempotency record when the handler throws', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'received', attempts: 0 });
    let fail = true;
    const handler: EventHandler = async (ctx) => {
      await defaultHandler(ctx); // writes a sync job inside the transaction...
      if (fail) throw new HandlerError('Upstream said no'); // ...which must roll back
    };
    const processor = new DeliveryProcessor({ db, clock, handler });

    const first = await processor.process('dlv_1', { trigger: 'webhook' });
    expect(first).toEqual({ outcome: 'failed', attemptNo: 1, error: 'Upstream said no' });
    expect(await status('dlv_1')).toMatchObject({
      processing_status: 'failed',
      last_error: 'Upstream said no',
    });
    expect(await syncJobs()).toBe(0);
    expect(await count(db, 'SELECT count(*) AS n FROM processed_events')).toBe(0);

    fail = false;
    const replay = await processor.process('dlv_1', { trigger: 'replay' });
    expect(replay.outcome).toBe('processed');
    expect(replay.attemptNo).toBe(2);
    expect(await syncJobs()).toBe(1);
  });

  it('explains a still-broken connection so support knows the fix', async () => {
    await db.query(
      `UPDATE connections SET status = 'refresh_failed', last_refresh_error = 'invalid_grant' WHERE id = 'con_1'`,
    );
    await insertDelivery(db, { id: 'dlv_1', status: 'failed' });
    const result = await new DeliveryProcessor({ db, clock }).process('dlv_1', {
      trigger: 'replay',
    });
    expect(result.outcome).toBe('failed');
    expect(result.error).toBe(
      'Connection is refresh_failed: invalid_grant. The customer needs to reconnect stripe.',
    );
  });

  it('never processes a delivery whose signature did not verify', async () => {
    await insertDelivery(db, {
      id: 'dlv_1',
      status: 'rejected',
      signature: 'invalid',
      attempts: 0,
    });
    const result = await new DeliveryProcessor({ db, clock }).process('dlv_1', {
      trigger: 'replay',
    });
    expect(result.outcome).toBe('invalid_signature');
    expect(await attempts('dlv_1')).toBe(0);
    expect(await syncJobs()).toBe(0);
  });

  it('enforces the attempt limit', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed', attempts: 3 });
    const processor = new DeliveryProcessor({ db, clock });
    const result = await processor.process('dlv_1', { trigger: 'replay', maxAttempts: 3 });
    expect(result.outcome).toBe('attempt_limit');
    expect((await status('dlv_1'))?.attempts).toBe(3);
  });

  it('reports in_progress while another claim is live, and recovers once the lease expires', async () => {
    await insertDelivery(db, {
      id: 'dlv_1',
      status: 'processing',
      attempts: 1,
      claimedUntil: new Date(clock().getTime() + 30_000),
    });
    const processor = new DeliveryProcessor({ db, clock });
    expect((await processor.process('dlv_1', { trigger: 'replay' })).outcome).toBe('in_progress');

    clock.advance(30_001); // the original processor crashed and its lease ran out
    const recovered = await processor.process('dlv_1', { trigger: 'replay' });
    expect(recovered).toMatchObject({ outcome: 'processed', attemptNo: 2 });
  });

  it('rolls back an attempt whose claim was taken over before it committed', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed', attempts: 1 });
    const handler: EventHandler = async (ctx) => {
      await defaultHandler(ctx);
      // Simulate a second processor re-claiming after our lease expired.
      await ctx.tx.query('UPDATE webhook_deliveries SET attempts = attempts + 1 WHERE id = $1', [
        ctx.delivery.id,
      ]);
    };
    const result = await new DeliveryProcessor({ db, clock, handler }).process('dlv_1', {
      trigger: 'replay',
    });
    expect(result.outcome).toBe('in_progress');
    expect(result.error).toMatch(/rolled back/);
    expect(await syncJobs()).toBe(0);
    expect(await count(db, 'SELECT count(*) AS n FROM processed_events')).toBe(0);
  });

  it('returns not_found for unknown deliveries', async () => {
    const result = await new DeliveryProcessor({ db, clock }).process('dlv_nope', {
      trigger: 'replay',
    });
    expect(result.outcome).toBe('not_found');
  });

  it('revokes the connection on uninstall events', async () => {
    await insertDelivery(db, {
      id: 'dlv_1',
      status: 'received',
      attempts: 0,
      eventType: 'app.uninstalled',
      payload: { id: 'evt_u', type: 'app.uninstalled', account: 'acct_con_1' },
    });
    await new DeliveryProcessor({ db, clock }).process('dlv_1', { trigger: 'webhook' });
    const { rows } = await db.query<{ status: string }>(
      `SELECT status FROM connections WHERE id = 'con_1'`,
    );
    expect(rows[0]?.status).toBe('revoked');
  });
});
