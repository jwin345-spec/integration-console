import type { ReplayOutcome, ReplayResult } from '../../shared/types.js';
import type { Clock } from '../clock.js';
import type { Db, Queryable } from '../db/types.js';
import type { ConnectionRow } from './customers.js';
import { defaultHandler, type DeliveryRow, type EventHandler } from './handlers.js';

export interface ProcessOptions {
  trigger: 'webhook' | 'replay';
  actorId?: string | null;
  /** Refuse to start another attempt once this many have been made. */
  maxAttempts?: number | null;
}

export interface ProcessorOptions {
  db: Db;
  clock: Clock;
  handler?: EventHandler;
  /** How long a claim protects a delivery from a second processor. */
  leaseMs?: number;
}

/** Thrown inside the transaction when our claim was taken over; forces a rollback. */
class LeaseLostError extends Error {}

const CLAIM_SQL = `
UPDATE webhook_deliveries
SET processing_status = 'processing', attempts = attempts + 1, claimed_until = $2
WHERE id = $1
  AND signature_status = 'valid'
  AND ($3::int IS NULL OR attempts < $3::int)
  AND (processing_status IN ('received', 'failed')
       OR (processing_status = 'processing' AND claimed_until <= $4))
RETURNING *`;

/** Every terminal write is fenced on the attempt number we claimed. */
const FENCE = `id = $1 AND attempts = $2 AND processing_status = 'processing'`;

/**
 * The single code path that processes a webhook delivery, used both when a
 * provider delivers it and when support replays it.
 *
 * Exactly-once side effects rest on two layers:
 * 1. Claim: an atomic compare-and-set moves the delivery to `processing` and
 *    bumps `attempts`. A concurrent second call (a double-clicked Replay) finds
 *    nothing to claim and returns `in_progress` without doing any work. A claim
 *    is a lease, so a processor that crashed mid-way does not wedge the
 *    delivery forever.
 * 2. Idempotency ledger: inside one transaction the processor inserts
 *    `(provider, provider_event_id)` into `processed_events`, runs the handler,
 *    and marks the delivery processed. If the provider sent the same event
 *    twice as separate deliveries, the second insert conflicts and the
 *    delivery is recorded as a `duplicate` with no side effects. If the
 *    handler throws, the whole transaction (ledger row included) rolls back,
 *    so the event can be retried later.
 *
 * The final status write is fenced on the claimed attempt number: if the lease
 * expired and someone else re-claimed the delivery meanwhile, this attempt's
 * transaction rolls back instead of committing effects twice.
 */
export class DeliveryProcessor {
  private readonly db: Db;
  private readonly clock: Clock;
  private readonly handler: EventHandler;
  private readonly leaseMs: number;

  constructor(options: ProcessorOptions) {
    this.db = options.db;
    this.clock = options.clock;
    this.handler = options.handler ?? defaultHandler;
    this.leaseMs = options.leaseMs ?? 60_000;
  }

  async process(deliveryId: string, options: ProcessOptions): Promise<ReplayResult> {
    const now = this.clock();
    const claimed = await this.db.query<DeliveryRow>(CLAIM_SQL, [
      deliveryId,
      new Date(now.getTime() + this.leaseMs),
      options.maxAttempts ?? null,
      now,
    ]);
    const delivery = claimed.rows[0];
    if (!delivery) {
      return {
        outcome: await this.explainUnclaimable(deliveryId, options),
        attemptNo: null,
        error: null,
      };
    }

    const attemptNo = delivery.attempts;
    await this.db.query(
      `INSERT INTO delivery_attempts (delivery_id, attempt_no, trigger, actor_id, started_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [deliveryId, attemptNo, options.trigger, options.actorId ?? null, now],
    );

    let outcome: ReplayOutcome;
    let error: string | null = null;
    try {
      outcome = await this.db.transaction((tx) => this.apply(tx, delivery, attemptNo));
    } catch (caught) {
      if (caught instanceof LeaseLostError) {
        outcome = 'in_progress';
        error = 'Claim expired and was taken over by another processor; changes rolled back';
      } else {
        outcome = 'failed';
        error = caught instanceof Error ? caught.message : String(caught);
        await this.db.query(
          `UPDATE webhook_deliveries
           SET processing_status = 'failed', last_error = $3, claimed_until = NULL
           WHERE ${FENCE}`,
          [deliveryId, attemptNo, error],
        );
      }
    }

    await this.db.query(
      `UPDATE delivery_attempts SET finished_at = $3, outcome = $4, error = $5
       WHERE delivery_id = $1 AND attempt_no = $2`,
      [deliveryId, attemptNo, this.clock(), outcome, error],
    );
    return { outcome, attemptNo, error };
  }

  private async apply(
    tx: Queryable,
    delivery: DeliveryRow,
    attemptNo: number,
  ): Promise<ReplayOutcome> {
    const now = this.clock();
    const ledger = await tx.query(
      `INSERT INTO processed_events (provider, provider_event_id, delivery_id, processed_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING delivery_id`,
      [delivery.provider, delivery.provider_event_id, delivery.id, now],
    );

    let outcome: ReplayOutcome;
    if (ledger.rows.length === 0) {
      outcome = 'duplicate';
    } else {
      const { rows } = await tx.query<ConnectionRow>('SELECT * FROM connections WHERE id = $1', [
        delivery.connection_id,
      ]);
      const connection = rows[0];
      if (!connection) throw new Error(`Connection ${delivery.connection_id} no longer exists`);
      await this.handler({ tx, delivery, connection, now });
      outcome = 'processed';
    }

    const fenced = await tx.query(
      `UPDATE webhook_deliveries
       SET processing_status = $3, processed_at = $4, last_error = NULL, claimed_until = NULL
       WHERE ${FENCE} RETURNING id`,
      [delivery.id, attemptNo, outcome, now],
    );
    if (fenced.rows.length === 0) throw new LeaseLostError();
    return outcome;
  }

  /** Works out why the claim matched nothing, for a precise API response. */
  private async explainUnclaimable(
    deliveryId: string,
    options: ProcessOptions,
  ): Promise<ReplayOutcome> {
    const { rows } = await this.db.query<DeliveryRow>(
      'SELECT * FROM webhook_deliveries WHERE id = $1',
      [deliveryId],
    );
    const row = rows[0];
    if (!row) return 'not_found';
    if (row.signature_status !== 'valid') return 'invalid_signature';
    if (row.processing_status === 'processed' || row.processing_status === 'duplicate') {
      return 'already_processed';
    }
    if (row.processing_status === 'processing') return 'in_progress';
    const max = options.maxAttempts ?? null;
    if (max !== null && row.attempts >= max) return 'attempt_limit';
    // The row changed between the claim and this read; another caller won.
    return 'in_progress';
  }
}
