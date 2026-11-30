import type {
  Provider,
  ProcessingStatus,
  ReplayOutcome,
  SignatureStatus,
} from '../../shared/types.js';
import type { Clock } from '../clock.js';
import type { Queryable } from '../db/types.js';
import { HttpError } from '../errors.js';
import { newId } from '../ids.js';
import type { DeliveryProcessor } from './processor.js';
import { SIGNATURE_HEADER, verifySignature } from './signature.js';

export interface IngestDeps {
  db: Queryable;
  processor: DeliveryProcessor;
  clock: Clock;
  webhookSecrets: Partial<Record<Provider, string>>;
}

export interface IngestResult {
  deliveryId: string;
  signatureStatus: SignatureStatus;
  outcome: ReplayOutcome | 'rejected';
}

interface EventEnvelope {
  id: string;
  type: string;
  account: string;
}

function parseEnvelope(rawBody: string): { envelope: EventEnvelope; payload: unknown } {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body is not valid JSON');
  }
  const p = payload as Partial<Record<keyof EventEnvelope, unknown>> | null;
  if (
    typeof p !== 'object' ||
    p === null ||
    typeof p.id !== 'string' ||
    typeof p.type !== 'string' ||
    typeof p.account !== 'string'
  ) {
    throw new HttpError(400, 'invalid_event', 'Event needs string `id`, `type` and `account`');
  }
  return { envelope: { id: p.id, type: p.type, account: p.account }, payload };
}

/** Header names worth keeping for support; the rest are noise. */
const KEPT_HEADERS = [
  'content-type',
  'user-agent',
  SIGNATURE_HEADER,
  'authorization',
  'x-request-id',
];

/**
 * Production intake: verify, persist, then process through the same
 * `DeliveryProcessor` that replay uses. Unverified deliveries are stored as
 * `rejected` (support needs to see them, e.g. after a secret rotation) but are
 * never processed or replayable.
 */
export async function ingestWebhook(
  deps: IngestDeps,
  provider: Provider,
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
): Promise<IngestResult> {
  const secret = deps.webhookSecrets[provider];
  if (!secret) throw new HttpError(404, 'unknown_provider', `No webhook secret for ${provider}`);
  const { envelope, payload } = parseEnvelope(rawBody);

  const { rows } = await deps.db.query<{ id: string; customer_id: string }>(
    'SELECT id, customer_id FROM connections WHERE provider = $1 AND external_account_id = $2',
    [provider, envelope.account],
  );
  const connection = rows[0];
  if (!connection) {
    throw new HttpError(422, 'unknown_account', `No ${provider} connection for that account`);
  }

  const now = deps.clock();
  const sigHeader = headers[SIGNATURE_HEADER];
  const signatureStatus = verifySignature(
    rawBody,
    Array.isArray(sigHeader) ? sigHeader[0] : sigHeader,
    secret,
    now,
  );
  const status: ProcessingStatus = signatureStatus === 'valid' ? 'received' : 'rejected';
  const kept = Object.fromEntries(
    KEPT_HEADERS.filter((h) => headers[h] !== undefined).map((h) => [h, headers[h]]),
  );

  const deliveryId = newId('dlv');
  await deps.db.query(
    `INSERT INTO webhook_deliveries
       (id, customer_id, connection_id, provider, provider_event_id, event_type, headers, payload,
        signature_status, processing_status, last_error, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12)`,
    [
      deliveryId,
      connection.customer_id,
      connection.id,
      provider,
      envelope.id,
      envelope.type,
      JSON.stringify(kept),
      JSON.stringify(payload),
      signatureStatus,
      status,
      signatureStatus === 'valid' ? null : `Signature ${signatureStatus}`,
      now,
    ],
  );

  if (signatureStatus !== 'valid') {
    return { deliveryId, signatureStatus, outcome: 'rejected' };
  }
  const result = await deps.processor.process(deliveryId, { trigger: 'webhook' });
  return { deliveryId, signatureStatus, outcome: result.outcome };
}
