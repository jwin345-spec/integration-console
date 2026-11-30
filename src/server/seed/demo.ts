import type { ConnectionStatus, Provider, Role } from '../../shared/types.js';
import type { Queryable } from '../db/types.js';
import { signPayload } from '../services/signature.js';

/**
 * Deterministic demo data. Every company is fictional and every email address
 * uses the reserved `.example` TLD. A seeded PRNG keeps the data identical
 * between runs, so screenshots and tests line up.
 */

export const DEMO_USERS: { id: string; username: string; displayName: string; role: Role }[] = [
  { id: 'usr_viewer', username: 'vera.viewer', displayName: 'Vera (viewer)', role: 'viewer' },
  { id: 'usr_support', username: 'sam.support', displayName: 'Sam (support)', role: 'support' },
  { id: 'usr_admin', username: 'ada.admin', displayName: 'Ada (admin)', role: 'admin' },
];

interface ConnectionSpec {
  provider: Provider;
  status?: ConnectionStatus;
  /** Token expiry relative to now, in days (negative = already expired). */
  expiresInDays: number | null;
  refreshError?: string;
}

interface CustomerSpec {
  id: string;
  name: string;
  domain: string;
  plan: string;
  connections: ConnectionSpec[];
}

export const DEMO_CUSTOMERS: CustomerSpec[] = [
  {
    id: 'cus_brightwater',
    name: 'Brightwater Bakery Supply',
    domain: 'brightwater-bakery.example',
    plan: 'growth',
    connections: [
      { provider: 'stripe', expiresInDays: null },
      { provider: 'shopify', expiresInDays: 45 },
    ],
  },
  {
    id: 'cus_tidewell',
    name: 'Tidewell Logistics',
    domain: 'tidewell-logistics.example',
    plan: 'enterprise',
    connections: [
      {
        provider: 'hubspot',
        status: 'refresh_failed',
        expiresInDays: -1,
        refreshError:
          'invalid_grant: refresh token was revoked by the user (contact ops@tidewell-logistics.example)',
      },
      { provider: 'slack', expiresInDays: 30 },
      { provider: 'stripe', expiresInDays: null },
    ],
  },
  {
    id: 'cus_orchid_oak',
    name: 'Orchid & Oak Interiors',
    domain: 'orchid-and-oak.example',
    plan: 'starter',
    connections: [
      { provider: 'shopify', expiresInDays: 3 },
      { provider: 'hubspot', expiresInDays: 6 },
    ],
  },
  {
    id: 'cus_quillfeather',
    name: 'Quillfeather Analytics',
    domain: 'quillfeather.example',
    plan: 'growth',
    connections: [
      { provider: 'hubspot', expiresInDays: 20 },
      { provider: 'slack', expiresInDays: 60 },
    ],
  },
  {
    id: 'cus_harborlight',
    name: 'Harborlight Books',
    domain: 'harborlight-books.example',
    plan: 'starter',
    connections: [
      { provider: 'slack', expiresInDays: -2 },
      { provider: 'shopify', expiresInDays: 12 },
    ],
  },
  {
    id: 'cus_copperline',
    name: 'Copperline Bicycle Works',
    domain: 'copperline-bikes.example',
    plan: 'growth',
    connections: [
      { provider: 'stripe', status: 'revoked', expiresInDays: null },
      { provider: 'shopify', expiresInDays: 25 },
    ],
  },
  {
    id: 'cus_pinecrest',
    name: 'Pinecrest Veterinary Group',
    domain: 'pinecrest-vets.example',
    plan: 'enterprise',
    connections: [
      { provider: 'stripe', expiresInDays: null },
      { provider: 'hubspot', expiresInDays: 1 },
      { provider: 'slack', expiresInDays: 40 },
    ],
  },
  {
    id: 'cus_lumen_dairy',
    name: 'Lumen Goat Dairy Co-op',
    domain: 'lumen-dairy.example',
    plan: 'starter',
    connections: [{ provider: 'stripe', expiresInDays: null }],
  },
];

const SCOPES: Record<Provider, string[]> = {
  stripe: ['read_write'],
  hubspot: ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.deals.read'],
  shopify: ['read_orders', 'read_customers', 'write_fulfillments'],
  slack: ['chat:write', 'channels:read', 'users:read.email'],
};

const EVENTS: Record<Provider, { type: string; object: string }[]> = {
  stripe: [
    { type: 'invoice.paid', object: 'invoice' },
    { type: 'customer.updated', object: 'customer' },
    { type: 'charge.refunded', object: 'charge' },
  ],
  hubspot: [
    { type: 'contact.propertyChange', object: 'contact' },
    { type: 'deal.creation', object: 'deal' },
  ],
  shopify: [
    { type: 'orders.create', object: 'order' },
    { type: 'customers.update', object: 'customer' },
    { type: 'fulfillments.update', object: 'fulfillment' },
  ],
  slack: [{ type: 'member_joined_channel', object: 'member' }],
};

const API_CALLS: Record<Provider, { method: string; url: string }[]> = {
  stripe: [
    { method: 'GET', url: 'https://api.stripe.com/v1/invoices?limit=100' },
    { method: 'GET', url: 'https://api.stripe.com/v1/customers?limit=100' },
  ],
  hubspot: [
    { method: 'GET', url: 'https://api.hubapi.com/crm/v3/objects/contacts?limit=100' },
    { method: 'PATCH', url: 'https://api.hubapi.com/crm/v3/objects/contacts/batch/update' },
  ],
  shopify: [
    { method: 'GET', url: 'https://{shop}.myshopify.com/admin/api/2026-10/orders.json?status=any' },
    { method: 'POST', url: 'https://{shop}.myshopify.com/admin/api/2026-10/fulfillments.json' },
  ],
  slack: [{ method: 'POST', url: 'https://slack.com/api/chat.postMessage' }],
};

const TRANSIENT_ERRORS = [
  'Timed out after 10000ms waiting for the provider API',
  '429 Too Many Requests (retry-after: 30)',
  'ECONNRESET while reading response body',
  '503 Service Unavailable from provider',
];

const FIRST_NAMES = ['maria', 'devon', 'aiko', 'tomasz', 'priya', 'olu', 'greta', 'luis'];

/** mulberry32: tiny, fast, good enough for demo data. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SeedOptions {
  now: Date;
  webhookSecrets: Record<Provider, string>;
  days?: number;
  seed?: number;
}

export interface SeedSummary {
  customers: number;
  connections: number;
  deliveries: number;
  apiCalls: number;
  syncJobs: number;
}

export async function seedDemo(db: Queryable, options: SeedOptions): Promise<SeedSummary> {
  const rand = prng(options.seed ?? 42);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const now = options.now.getTime();
  const days = options.days ?? 14;
  const DAY = 86_400_000;
  const at = (msAgo: number) => new Date(Math.floor((now - msAgo) / 1000) * 1000);
  const summary: SeedSummary = {
    customers: 0,
    connections: 0,
    deliveries: 0,
    apiCalls: 0,
    syncJobs: 0,
  };
  let counter = 0;
  const id = (prefix: string) => `${prefix}_${(++counter).toString(36).padStart(6, '0')}`;

  for (const u of DEMO_USERS) {
    await db.query('INSERT INTO users (id, username, display_name, role) VALUES ($1, $2, $3, $4)', [
      u.id,
      u.username,
      u.displayName,
      u.role,
    ]);
  }

  for (const c of DEMO_CUSTOMERS) {
    const slug = c.id.replace(/^cus_/, '').replace(/_/g, '-');
    await db.query(
      'INSERT INTO customers (id, name, slug, plan, created_at) VALUES ($1, $2, $3, $4, $5)',
      [c.id, c.name, slug, c.plan, at(200 * DAY + rand() * 100 * DAY)],
    );
    summary.customers += 1;

    for (const spec of c.connections) {
      const connId = `con_${slug.replace(/-/g, '_')}_${spec.provider}`;
      const account = `acct_${slug.split('-')[0] ?? slug}_${spec.provider}`;
      const status = spec.status ?? 'active';
      await db.query(
        `INSERT INTO connections (id, customer_id, provider, external_account_id, status, scopes,
           token_expires_at, last_refresh_at, last_refresh_error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          connId,
          c.id,
          spec.provider,
          account,
          status,
          SCOPES[spec.provider],
          spec.expiresInDays === null ? null : at(-spec.expiresInDays * DAY),
          spec.expiresInDays === null ? null : at(rand() * 2 * DAY),
          spec.refreshError ?? null,
        ],
      );
      summary.connections += 1;
      const broken = status !== 'active';
      const person = () =>
        `${pick(FIRST_NAMES)}.${pick(['ng', 'okafor', 'berg', 'silva'])}@${c.domain}`;
      const processedEvents: { eventId: string; payload: unknown }[] = [];

      // Webhook deliveries.
      const deliveryCount = 8 + Math.floor(rand() * 10);
      for (let i = 0; i < deliveryCount; i += 1) {
        const event = pick(EVENTS[spec.provider]);
        const receivedAt = at(rand() * days * DAY);
        const roll = rand();
        let eventId = `evt_${spec.provider}_${(++counter).toString(36)}`;
        let processing: string;
        let signature = 'valid';
        let error: string | null = null;
        if (broken && status === 'refresh_failed' && roll < 0.6) {
          processing = 'failed';
          error = `Connection is refresh_failed: ${spec.refreshError ?? 'refresh failed'}. The customer needs to reconnect ${spec.provider}.`;
        } else if (roll < 0.1) {
          processing = 'failed';
          error = pick(TRANSIENT_ERRORS);
        } else if (roll < 0.14) {
          processing = 'rejected';
          signature = 'invalid';
          error = 'Signature invalid';
        } else if (roll < 0.19 && processedEvents.length > 0) {
          processing = 'duplicate';
          eventId = pick(processedEvents).eventId;
        } else {
          processing = 'processed';
        }

        const payload = {
          id: eventId,
          type: event.type,
          account,
          created: Math.floor(receivedAt.getTime() / 1000),
          data: {
            object: {
              id: `${event.object.slice(0, 3)}_${Math.floor(rand() * 1e8).toString(36)}`,
              object: event.object,
              email: person(),
              ...(event.object === 'invoice'
                ? { amount_paid: Math.floor(rand() * 90_000) + 1000, currency: 'usd' }
                : {}),
              ...(event.object === 'order'
                ? { total_price: (rand() * 400 + 20).toFixed(2), line_items: Math.ceil(rand() * 6) }
                : {}),
            },
          },
        };
        const raw = JSON.stringify(payload);
        const headers = {
          'content-type': 'application/json',
          'user-agent': `${spec.provider}-webhooks/1.0`,
          'x-console-signature':
            signature === 'valid'
              ? signPayload(raw, options.webhookSecrets[spec.provider], receivedAt)
              : signPayload(raw, 'rotated-old-secret', receivedAt),
          'x-request-id': `req_${Math.floor(rand() * 1e12).toString(36)}`,
        };
        const deliveryId = id('dlv');
        const finished = processing === 'processed' || processing === 'duplicate';
        await db.query(
          `INSERT INTO webhook_deliveries (id, customer_id, connection_id, provider, provider_event_id,
             event_type, headers, payload, signature_status, processing_status, attempts, last_error,
             received_at, processed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14)`,
          [
            deliveryId,
            c.id,
            connId,
            spec.provider,
            eventId,
            event.type,
            JSON.stringify(headers),
            raw,
            signature,
            processing,
            processing === 'rejected' ? 0 : 1,
            error,
            receivedAt,
            finished ? new Date(receivedAt.getTime() + 300) : null,
          ],
        );
        if (processing !== 'rejected') {
          await db.query(
            `INSERT INTO delivery_attempts (delivery_id, attempt_no, trigger, started_at, finished_at, outcome, error)
             VALUES ($1, 1, 'webhook', $2, $3, $4, $5)`,
            [deliveryId, receivedAt, new Date(receivedAt.getTime() + 300), processing, error],
          );
        }
        if (processing === 'processed') {
          processedEvents.push({ eventId, payload });
          await db.query(
            `INSERT INTO processed_events (provider, provider_event_id, delivery_id, processed_at)
             VALUES ($1, $2, $3, $4)`,
            [spec.provider, eventId, deliveryId, new Date(receivedAt.getTime() + 300)],
          );
        }
        summary.deliveries += 1;
      }

      // Outbound API calls.
      const callCount = 6 + Math.floor(rand() * 8);
      for (let i = 0; i < callCount; i += 1) {
        const call = pick(API_CALLS[spec.provider]);
        const roll = rand();
        const failed = broken ? roll < 0.7 : roll < 0.12;
        const statusCode = failed ? (broken ? 401 : pick([429, 500, 502])) : 200;
        await db.query(
          `INSERT INTO api_calls (id, customer_id, connection_id, provider, method, url, status_code,
             duration_ms, request_headers, response_body, error, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
          [
            id('api'),
            c.id,
            connId,
            spec.provider,
            call.method,
            call.url.replace('{shop}', slug),
            statusCode,
            Math.floor(80 + rand() * (failed ? 9000 : 900)),
            JSON.stringify({
              authorization: `Bearer demo_${spec.provider}_${Math.floor(rand() * 1e12).toString(36)}`,
              'content-type': 'application/json',
            }),
            JSON.stringify(
              failed
                ? { error: statusCode === 401 ? 'invalid_token' : 'upstream_error' }
                : { results: Math.floor(rand() * 100), sample: { email: person() } },
            ),
            failed
              ? `HTTP ${statusCode}${statusCode === 401 ? ': access token rejected' : ''}`
              : null,
            at(rand() * days * DAY),
          ],
        );
        summary.apiCalls += 1;
      }

      // Scheduled sync jobs, roughly daily.
      for (let d = 0; d < days; d += 1) {
        if (rand() < 0.3) continue;
        const createdAt = at(d * DAY + rand() * DAY);
        const failed = broken ? d < 4 : rand() < 0.08;
        await db.query(
          `INSERT INTO sync_jobs (id, customer_id, connection_id, provider, kind, status,
             records_processed, error, created_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            id('job'),
            c.id,
            connId,
            spec.provider,
            d % 7 === 0 ? 'full' : 'incremental',
            failed ? 'failed' : 'succeeded',
            failed ? 0 : Math.floor(rand() * 2000),
            failed
              ? broken
                ? '401 Unauthorized: token refresh failed'
                : pick(TRANSIENT_ERRORS)
              : null,
            createdAt,
            new Date(createdAt.getTime() + 40_000),
          ],
        );
        summary.syncJobs += 1;
      }
    }
  }

  return summary;
}
