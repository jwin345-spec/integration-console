import type {
  DeliveryAttempt,
  DeliveryDetail,
  Provider,
  ReplayResult,
} from '../../shared/types.js';
import { type Actor, writeAudit } from '../audit.js';
import type { Clock } from '../clock.js';
import type { Queryable } from '../db/types.js';
import { redact, redactNullable } from '../redaction.js';
import type { DeliveryRow } from './handlers.js';
import type { DeliveryProcessor } from './processor.js';
import { getSettings } from './settings.js';

interface AttemptRow {
  attempt_no: number;
  trigger: 'webhook' | 'replay';
  actor_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  outcome: string | null;
  error: string | null;
}

/**
 * Loads one delivery with its attempt history. Headers, payload and error
 * text are redacted unless `reveal` is set; revealing is an audited,
 * admin-only action enforced by the caller.
 */
export async function getDelivery(
  db: Queryable,
  id: string,
  { reveal }: { reveal: boolean },
): Promise<DeliveryDetail | null> {
  const { rows } = await db.query<DeliveryRow>('SELECT * FROM webhook_deliveries WHERE id = $1', [
    id,
  ]);
  const row = rows[0];
  if (!row) return null;
  const attempts = await db.query<AttemptRow>(
    'SELECT * FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_no DESC',
    [id],
  );

  const text = reveal ? (s: string | null) => s : redactNullable;
  const headers = reveal ? { value: row.headers, paths: [] } : redact(row.headers);
  const payload = reveal ? { value: row.payload, paths: [] } : redact(row.payload);
  const history: DeliveryAttempt[] = attempts.rows.map((a) => ({
    attemptNo: a.attempt_no,
    trigger: a.trigger,
    actorId: a.actor_id,
    startedAt: new Date(a.started_at).toISOString(),
    finishedAt: a.finished_at ? new Date(a.finished_at).toISOString() : null,
    outcome: a.outcome,
    error: text(a.error),
  }));

  return {
    id: row.id,
    customerId: row.customer_id,
    provider: row.provider as Provider,
    providerEventId: row.provider_event_id,
    eventType: row.event_type,
    signatureStatus: row.signature_status as DeliveryDetail['signatureStatus'],
    processingStatus: row.processing_status as DeliveryDetail['processingStatus'],
    attempts: row.attempts,
    lastError: text(row.last_error),
    receivedAt: new Date(row.received_at).toISOString(),
    processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : null,
    headers: headers.value,
    payload: payload.value,
    redactedPaths: [
      ...headers.paths.map((p) => p.replace(/^\$/, '$headers')),
      ...payload.paths.map((p) => p.replace(/^\$/, '$payload')),
    ],
    history,
  };
}

export interface ReplayDeps {
  db: Queryable;
  processor: DeliveryProcessor;
  clock: Clock;
}

/**
 * Support-initiated replay. Runs the production processor (never a separate
 * "replay" code path) and audits every request, including refused ones, so
 * the log shows who tried what even when nothing ran.
 */
export async function replayDelivery(
  deps: ReplayDeps,
  deliveryId: string,
  actor: Actor,
): Promise<ReplayResult> {
  const settings = await getSettings(deps.db);
  const result: ReplayResult = settings.replayEnabled
    ? await deps.processor.process(deliveryId, {
        trigger: 'replay',
        actorId: actor.id,
        maxAttempts: settings.maxReplayAttempts,
      })
    : { outcome: 'replay_disabled', attemptNo: null, error: null };

  await writeAudit(deps.db, {
    actor,
    action: 'delivery.replay',
    targetType: 'webhook_delivery',
    targetId: deliveryId,
    outcome: result.outcome,
    details: {
      attemptNo: result.attemptNo,
      ...(result.error ? { error: redactNullable(result.error) } : {}),
    },
    at: deps.clock(),
  });
  return result;
}
