import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/server/db/types.js';
import { HttpError } from '../src/server/errors.js';
import { getTimeline, type TimelineQuery } from '../src/server/services/timeline.js';
import type { TimelineItem } from '../src/shared/types.js';
import {
  createTestDb,
  insertApiCall,
  insertConnection,
  insertCustomer,
  insertDelivery,
  insertSyncJob,
} from './helpers/db.js';

const t = (minute: number) => new Date(Date.UTC(2026, 10, 20, 10, minute));

let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  await insertCustomer(db);
  await insertCustomer(db, 'cus_other', 'Other Co');
  await insertConnection(db);
  await insertConnection(db, { id: 'con_other', customerId: 'cus_other' });
});

afterEach(async () => {
  await db.close();
});

async function collectAll(q: Omit<TimelineQuery, 'cursor'>): Promise<TimelineItem[][]> {
  const pages: TimelineItem[][] = [];
  let cursor: string | undefined;
  do {
    const page = await getTimeline(db, { ...q, cursor });
    pages.push(page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return pages;
}

describe('timeline merge', () => {
  it('merges deliveries, API calls and sync jobs newest first', async () => {
    await insertDelivery(db, { id: 'dlv_a', receivedAt: t(1), status: 'processed' });
    await insertApiCall(db, { id: 'api_a', at: t(3) });
    await insertSyncJob(db, { id: 'job_a', at: t(2) });
    await insertDelivery(db, { id: 'dlv_b', receivedAt: t(4) });

    const { items, nextCursor } = await getTimeline(db, { customerId: 'cus_1', limit: 10 });
    expect(items.map((i) => i.id)).toEqual(['dlv_b', 'api_a', 'job_a', 'dlv_a']);
    expect(items.map((i) => i.kind)).toEqual(['delivery', 'api_call', 'sync_job', 'delivery']);
    expect(nextCursor).toBeNull();
  });

  it('normalises each source status into ok / failed / pending', async () => {
    await insertDelivery(db, {
      id: 'dlv_dup',
      receivedAt: t(1),
      status: 'duplicate',
      lastError: null,
    });
    await insertDelivery(db, {
      id: 'dlv_rej',
      receivedAt: t(2),
      status: 'rejected',
      signature: 'invalid',
    });
    await insertApiCall(db, { id: 'api_500', at: t(3), status: 500 });
    await insertApiCall(db, { id: 'api_net', at: t(4), status: null, error: 'ECONNRESET' });
    await insertSyncJob(db, { id: 'job_q', at: t(5), status: 'queued' });

    const { items } = await getTimeline(db, { customerId: 'cus_1', limit: 10 });
    const byId = Object.fromEntries(items.map((i) => [i.id, [i.status, i.rawStatus]]));
    expect(byId).toEqual({
      dlv_dup: ['ok', 'duplicate'],
      dlv_rej: ['failed', 'rejected'],
      api_500: ['failed', '500'],
      api_net: ['failed', 'error'],
      job_q: ['pending', 'queued'],
    });
  });

  it("never leaks another customer's events", async () => {
    await insertDelivery(db, { id: 'dlv_mine', receivedAt: t(1) });
    await insertDelivery(db, {
      id: 'dlv_theirs',
      customerId: 'cus_other',
      connectionId: 'con_other',
      receivedAt: t(2),
    });
    const { items } = await getTimeline(db, { customerId: 'cus_1', limit: 10 });
    expect(items.map((i) => i.id)).toEqual(['dlv_mine']);
  });

  it('redacts emails and credentials in titles and details', async () => {
    await insertDelivery(db, {
      id: 'dlv_pii',
      receivedAt: t(1),
      lastError: 'Contact owner@acme.example; got Bearer abcdefghijkl',
    });
    await insertApiCall(db, {
      id: 'api_pii',
      at: t(2),
      url: 'https://api.test/v1/search?email=a.b@acme.example',
    });
    const { items } = await getTimeline(db, { customerId: 'cus_1', limit: 10 });
    expect(items.find((i) => i.id === 'dlv_pii')?.detail).toBe(
      'Contact o***@acme.example; got Bearer [REDACTED]',
    );
    expect(items.find((i) => i.id === 'api_pii')?.title).toBe(
      'GET https://api.test/v1/search?email=a***@acme.example',
    );
  });
});

describe('timeline pagination', () => {
  it('returns every item exactly once when many share a timestamp across page boundaries', async () => {
    // Seven events in the same millisecond, across all three sources.
    for (const id of ['dlv_1', 'dlv_2', 'dlv_3'])
      await insertDelivery(db, { id, receivedAt: t(5) });
    for (const id of ['api_1', 'api_2']) await insertApiCall(db, { id, at: t(5) });
    for (const id of ['job_1', 'job_2']) await insertSyncJob(db, { id, at: t(5) });
    await insertDelivery(db, { id: 'dlv_old', receivedAt: t(1) });

    const pages = await collectAll({ customerId: 'cus_1', limit: 3 });
    const ids = pages.flat().map((i) => i.id);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 2]);
    expect(new Set(ids).size).toBe(8);
    expect(ids.at(-1)).toBe('dlv_old');
    // Total order: kind DESC, then id DESC inside one timestamp.
    expect(ids.slice(0, 7)).toEqual([
      'job_2',
      'job_1',
      'dlv_3',
      'dlv_2',
      'dlv_1',
      'api_2',
      'api_1',
    ]);
  });

  it('is not shifted by events inserted while the user pages', async () => {
    for (let m = 1; m <= 6; m += 1) await insertApiCall(db, { id: `api_${m}`, at: t(m) });
    const first = await getTimeline(db, { customerId: 'cus_1', limit: 3 });
    expect(first.items.map((i) => i.id)).toEqual(['api_6', 'api_5', 'api_4']);

    await insertApiCall(db, { id: 'api_new', at: t(30) });
    const second = await getTimeline(db, {
      customerId: 'cus_1',
      limit: 3,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map((i) => i.id)).toEqual(['api_3', 'api_2', 'api_1']);
    expect(second.nextCursor).toBeNull();
  });

  it('rejects a cursor reused with different filters', async () => {
    for (let m = 1; m <= 4; m += 1) await insertApiCall(db, { id: `api_${m}`, at: t(m) });
    const first = await getTimeline(db, { customerId: 'cus_1', limit: 2 });
    await expect(
      getTimeline(db, {
        customerId: 'cus_1',
        limit: 2,
        statuses: ['failed'],
        cursor: first.nextCursor ?? undefined,
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'cursor_filter_mismatch' });
  });

  it('rejects malformed cursors', async () => {
    for (const cursor of ['not-base64-json', Buffer.from('{"t":"nope"}').toString('base64url')]) {
      const error = await getTimeline(db, { customerId: 'cus_1', limit: 2, cursor }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).code).toBe('invalid_cursor');
    }
  });
});

describe('timeline filters', () => {
  beforeEach(async () => {
    await insertConnection(db, { id: 'con_hub', provider: 'hubspot' });
    await insertDelivery(db, {
      id: 'dlv_ok',
      receivedAt: t(1),
      status: 'processed',
      lastError: null,
    });
    await insertDelivery(db, { id: 'dlv_fail', receivedAt: t(2), status: 'failed' });
    await insertApiCall(db, { id: 'api_hub', at: t(3), provider: 'hubspot', status: 401 });
    await insertSyncJob(db, { id: 'job_run', at: t(4), status: 'running' });
  });

  const ids = async (q: Partial<TimelineQuery>) =>
    (await getTimeline(db, { customerId: 'cus_1', limit: 50, ...q })).items.map((i) => i.id);

  it('filters by normalised status', async () => {
    expect(await ids({ statuses: ['failed'] })).toEqual(['api_hub', 'dlv_fail']);
    expect(await ids({ statuses: ['pending', 'ok'] })).toEqual(['job_run', 'dlv_ok']);
  });

  it('filters by provider and kind', async () => {
    expect(await ids({ providers: ['hubspot'] })).toEqual(['api_hub']);
    expect(await ids({ kinds: ['delivery'] })).toEqual(['dlv_fail', 'dlv_ok']);
  });

  it('filters by a half-open time range [from, to)', async () => {
    expect(await ids({ from: t(2), to: t(4) })).toEqual(['api_hub', 'dlv_fail']);
    await expect(ids({ from: t(4), to: t(4) })).rejects.toMatchObject({ code: 'invalid_range' });
  });

  it('combines filters with pagination', async () => {
    const pages = await collectAll({ customerId: 'cus_1', limit: 1, statuses: ['failed', 'ok'] });
    expect(pages.flat().map((i) => i.id)).toEqual(['api_hub', 'dlv_fail', 'dlv_ok']);
  });
});
