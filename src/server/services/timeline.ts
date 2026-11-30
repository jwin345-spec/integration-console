import { createHash } from 'node:crypto';
import type {
  Provider,
  TimelineItem,
  TimelineKind,
  TimelinePage,
  TimelineStatus,
} from '../../shared/types.js';
import type { Queryable } from '../db/types.js';
import { HttpError } from '../errors.js';
import { redactNullable, redactString } from '../redaction.js';

export interface TimelineFilters {
  statuses?: readonly TimelineStatus[] | undefined;
  providers?: readonly Provider[] | undefined;
  kinds?: readonly TimelineKind[] | undefined;
  /** Inclusive lower bound. */
  from?: Date | undefined;
  /** Exclusive upper bound. */
  to?: Date | undefined;
}

export interface TimelineQuery extends TimelineFilters {
  customerId: string;
  limit: number;
  cursor?: string | undefined;
}

interface CursorPosition {
  occurredAt: Date;
  kind: TimelineKind;
  id: string;
}

interface CursorPayload {
  t: string;
  k: TimelineKind;
  i: string;
  f: string;
}

/**
 * Fingerprint of everything that defines the result set. A cursor minted under
 * one set of filters is rejected under another, instead of silently returning
 * a page that skips or repeats rows.
 */
function filterFingerprint(q: TimelineQuery): string {
  const norm = (xs: readonly string[] | undefined) => (xs ? [...xs].sort() : null);
  const canonical = JSON.stringify([
    q.customerId,
    norm(q.statuses),
    norm(q.providers),
    norm(q.kinds),
    q.from?.toISOString() ?? null,
    q.to?.toISOString() ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('base64url').slice(0, 16);
}

export function encodeCursor(position: CursorPosition, fingerprint: string): string {
  const payload: CursorPayload = {
    t: position.occurredAt.toISOString(),
    k: position.kind,
    i: position.id,
    f: fingerprint,
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeCursor(cursor: string, fingerprint: string): CursorPosition {
  const invalid = () => new HttpError(400, 'invalid_cursor', 'Cursor is malformed');
  let payload: Partial<CursorPayload>;
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorPayload;
  } catch {
    throw invalid();
  }
  if (
    typeof payload !== 'object' ||
    typeof payload.t !== 'string' ||
    typeof payload.k !== 'string' ||
    typeof payload.i !== 'string'
  ) {
    throw invalid();
  }
  const occurredAt = new Date(payload.t);
  if (Number.isNaN(occurredAt.getTime())) throw invalid();
  if (payload.f !== fingerprint) {
    throw new HttpError(400, 'cursor_filter_mismatch', 'Cursor was issued for different filters');
  }
  return { occurredAt, kind: payload.k, id: payload.i };
}

interface TimelineRow {
  kind: TimelineKind;
  id: string;
  provider: Provider;
  occurred_at: Date;
  status: TimelineStatus;
  raw_status: string;
  title: string;
  detail: string | null;
}

/**
 * Each source normalises its own status vocabulary into ok / failed / pending
 * in SQL, so the status filter and the keyset condition both run in the
 * database and pagination never has to over-fetch and filter in memory.
 */
const TIMELINE_SQL = `
SELECT * FROM (
  SELECT 'delivery'::text AS kind, d.id, d.provider, d.received_at AS occurred_at,
         CASE WHEN d.processing_status IN ('processed', 'duplicate') THEN 'ok'
              WHEN d.processing_status IN ('failed', 'rejected') THEN 'failed'
              ELSE 'pending' END AS status,
         d.processing_status AS raw_status,
         d.event_type AS title,
         d.last_error AS detail
  FROM webhook_deliveries d WHERE d.customer_id = $1
  UNION ALL
  SELECT 'api_call'::text, a.id, a.provider, a.occurred_at,
         CASE WHEN a.error IS NOT NULL OR a.status_code >= 400 THEN 'failed'
              WHEN a.status_code IS NULL THEN 'pending'
              ELSE 'ok' END,
         COALESCE(a.status_code::text, 'error'),
         a.method || ' ' || a.url,
         a.error
  FROM api_calls a WHERE a.customer_id = $1
  UNION ALL
  SELECT 'sync_job'::text, j.id, j.provider, j.created_at,
         CASE WHEN j.status = 'succeeded' THEN 'ok'
              WHEN j.status = 'failed' THEN 'failed'
              ELSE 'pending' END,
         j.status,
         j.kind,
         COALESCE(j.error, j.records_processed || ' records')
  FROM sync_jobs j WHERE j.customer_id = $1
) t
WHERE ($2::text[] IS NULL OR t.status = ANY($2::text[]))
  AND ($3::text[] IS NULL OR t.provider = ANY($3::text[]))
  AND ($4::text[] IS NULL OR t.kind = ANY($4::text[]))
  AND ($5::timestamptz IS NULL OR t.occurred_at >= $5::timestamptz)
  AND ($6::timestamptz IS NULL OR t.occurred_at < $6::timestamptz)
  AND ($7::timestamptz IS NULL OR (t.occurred_at, t.kind, t.id) < ($7::timestamptz, $8::text, $9::text))
ORDER BY t.occurred_at DESC, t.kind DESC, t.id DESC
LIMIT $10`;

const arrayOrNull = (xs: readonly string[] | undefined): string[] | null =>
  xs && xs.length > 0 ? [...xs] : null;

/**
 * Newest-first merge of deliveries, outbound API calls and sync jobs for one
 * customer, with keyset pagination on (occurred_at, kind, id). The tie-break
 * on kind and id makes the order total, so rows sharing a timestamp are never
 * duplicated or skipped across a page boundary, and rows inserted while a user
 * pages do not shift later pages.
 */
export async function getTimeline(db: Queryable, q: TimelineQuery): Promise<TimelinePage> {
  if (q.from && q.to && q.from >= q.to) {
    throw new HttpError(400, 'invalid_range', '`from` must be earlier than `to`');
  }
  const fingerprint = filterFingerprint(q);
  const after = q.cursor ? decodeCursor(q.cursor, fingerprint) : null;
  const { rows } = await db.query<TimelineRow>(TIMELINE_SQL, [
    q.customerId,
    arrayOrNull(q.statuses),
    arrayOrNull(q.providers),
    arrayOrNull(q.kinds),
    q.from ?? null,
    q.to ?? null,
    after?.occurredAt ?? null,
    after?.kind ?? null,
    after?.id ?? null,
    q.limit + 1,
  ]);

  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const items: TimelineItem[] = page.map((r) => ({
    kind: r.kind,
    id: r.id,
    provider: r.provider,
    occurredAt: new Date(r.occurred_at).toISOString(),
    status: r.status,
    rawStatus: r.raw_status,
    title: redactString(r.title),
    detail: redactNullable(r.detail),
  }));
  const last = page.at(-1);
  return {
    items,
    nextCursor:
      hasMore && last
        ? encodeCursor(
            { occurredAt: new Date(last.occurred_at), kind: last.kind, id: last.id },
            fingerprint,
          )
        : null,
  };
}
