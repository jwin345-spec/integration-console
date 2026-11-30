/**
 * Runs against a real PostgreSQL server when TEST_DATABASE_URL is set (CI does
 * this with a postgres:17 service). PGlite is a single connection, so only
 * here do concurrent replays really race on separate sessions and row locks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgDb } from '../src/server/db/pg.js';
import { dropAll, migrate } from '../src/server/db/schema.js';
import type { Db } from '../src/server/db/types.js';
import { defaultHandler, type EventHandler } from '../src/server/services/handlers.js';
import { DeliveryProcessor } from '../src/server/services/processor.js';
import { getTimeline } from '../src/server/services/timeline.js';
import {
  count,
  insertConnection,
  insertCustomer,
  insertDelivery,
  manualClock,
} from './helpers/db.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('PostgreSQL integration', () => {
  let db: Db;
  const clock = manualClock();
  // A slow handler widens the race window between concurrent sessions.
  const slowHandler: EventHandler = async (ctx) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await defaultHandler(ctx);
  };

  beforeAll(() => {
    db = createPgDb(url ?? '');
  });

  beforeEach(async () => {
    await dropAll(db);
    await migrate(db);
    await insertCustomer(db);
    await insertConnection(db, { account: 'acct_con_1' });
  });

  afterAll(async () => {
    await db.close();
  });

  it('processes exactly once under concurrent replays on separate connections', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'failed' });
    const processor = new DeliveryProcessor({ db, clock, handler: slowHandler });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => processor.process('dlv_1', { trigger: 'replay' })),
    );
    expect(results.filter((r) => r.outcome === 'processed')).toHaveLength(1);
    expect(await count(db, 'SELECT count(*) AS n FROM sync_jobs')).toBe(1);
    expect(await count(db, 'SELECT count(*) AS n FROM delivery_attempts')).toBe(1);
  });

  it('dedupes two deliveries of one event racing in separate transactions', async () => {
    await insertDelivery(db, { id: 'dlv_1', status: 'received', attempts: 0, eventId: 'evt_x' });
    await insertDelivery(db, { id: 'dlv_2', status: 'received', attempts: 0, eventId: 'evt_x' });
    const processor = new DeliveryProcessor({ db, clock, handler: slowHandler });
    const [a, b] = await Promise.all([
      processor.process('dlv_1', { trigger: 'webhook' }),
      processor.process('dlv_2', { trigger: 'webhook' }),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(['duplicate', 'processed']);
    expect(await count(db, 'SELECT count(*) AS n FROM sync_jobs')).toBe(1);
  });

  it('keeps the audit log append-only', async () => {
    await db.query(
      `INSERT INTO audit_log (at, action, target_type, outcome) VALUES (now(), 'x', 'y', 'ok')`,
    );
    await expect(db.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
  });

  it('pages the merged timeline with the same SQL as PGlite', async () => {
    for (let i = 0; i < 5; i += 1) {
      await insertDelivery(db, { id: `dlv_${i}`, receivedAt: new Date(Date.UTC(2026, 10, 20, 9)) });
    }
    const first = await getTimeline(db, { customerId: 'cus_1', limit: 3 });
    const second = await getTimeline(db, {
      customerId: 'cus_1',
      limit: 3,
      cursor: first.nextCursor ?? undefined,
    });
    expect([...first.items, ...second.items].map((i) => i.id)).toEqual([
      'dlv_4',
      'dlv_3',
      'dlv_2',
      'dlv_1',
      'dlv_0',
    ]);
  });
});
