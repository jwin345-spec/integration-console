import type { Queryable } from '../db/types.js';
import { newId } from '../ids.js';
import type { ConnectionRow } from './customers.js';

export interface DeliveryRow {
  id: string;
  customer_id: string;
  connection_id: string;
  provider: string;
  provider_event_id: string;
  event_type: string;
  headers: unknown;
  payload: unknown;
  signature_status: string;
  processing_status: string;
  attempts: number;
  last_error: string | null;
  claimed_until: Date | null;
  received_at: Date;
  processed_at: Date | null;
}

export interface HandlerContext {
  /** Writes here commit atomically with the event's idempotency record. */
  tx: Queryable;
  delivery: DeliveryRow;
  connection: ConnectionRow;
  now: Date;
}

export type EventHandler = (ctx: HandlerContext) => Promise<void>;

/** A business-level failure: the delivery is marked failed with this message. */
export class HandlerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandlerError';
  }
}

const UNINSTALL_EVENTS = new Set(['app.uninstalled', 'account.application.deauthorized']);

interface ObjectPayload {
  data?: { object?: { id?: unknown; object?: unknown } };
}

/**
 * Production handling for a verified delivery. Object change events schedule
 * an incremental sync for that object type; uninstall events revoke the
 * connection; anything else is acknowledged as a no-op.
 */
export const defaultHandler: EventHandler = async ({ tx, delivery, connection, now }) => {
  if (UNINSTALL_EVENTS.has(delivery.event_type)) {
    await tx.query(`UPDATE connections SET status = 'revoked' WHERE id = $1`, [connection.id]);
    return;
  }

  const object = (delivery.payload as ObjectPayload).data?.object;
  if (!object) return;

  if (typeof object.id !== 'string' || object.id === '') {
    throw new HandlerError('Payload is missing data.object.id');
  }
  if (connection.status !== 'active') {
    const why = connection.last_refresh_error ? `: ${connection.last_refresh_error}` : '';
    throw new HandlerError(
      `Connection is ${connection.status}${why}. The customer needs to reconnect ${connection.provider}.`,
    );
  }

  const objectType =
    typeof object.object === 'string' ? object.object : delivery.event_type.split('.')[0];
  await tx.query(
    `INSERT INTO sync_jobs (id, customer_id, connection_id, provider, kind, status, trigger_delivery_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7)`,
    [
      newId('job'),
      delivery.customer_id,
      connection.id,
      delivery.provider,
      `incremental:${objectType ?? 'unknown'}`,
      delivery.id,
      now,
    ],
  );
};
