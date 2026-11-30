import type { Queryable } from './types.js';

/**
 * Schema for PostgreSQL 13+ (and PGlite). Every timestamp is `TIMESTAMPTZ(3)`:
 * millisecond precision matches a JavaScript `Date`, so a timeline cursor built
 * from a row's timestamp compares exactly equal to that row on the next page.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  username     TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('viewer', 'support', 'admin')),
  disabled     BOOLEAN NOT NULL DEFAULT false
)`,
  `CREATE TABLE IF NOT EXISTS customers (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  slug       TEXT NOT NULL UNIQUE,
  plan       TEXT NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
)`,
  `CREATE TABLE IF NOT EXISTS connections (
  id                  TEXT PRIMARY KEY,
  customer_id         TEXT NOT NULL REFERENCES customers(id),
  provider            TEXT NOT NULL,
  external_account_id TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('active', 'refresh_failed', 'revoked')),
  scopes              TEXT[] NOT NULL DEFAULT '{}',
  token_expires_at    TIMESTAMPTZ(3),
  last_refresh_at     TIMESTAMPTZ(3),
  last_refresh_error  TEXT,
  UNIQUE (provider, external_account_id)
)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT NOT NULL REFERENCES customers(id),
  connection_id     TEXT NOT NULL REFERENCES connections(id),
  provider          TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  headers           JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload           JSONB NOT NULL,
  signature_status  TEXT NOT NULL CHECK (signature_status IN ('valid', 'invalid', 'missing')),
  processing_status TEXT NOT NULL CHECK (processing_status IN
                    ('received', 'processing', 'processed', 'failed', 'duplicate', 'rejected')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  claimed_until     TIMESTAMPTZ(3),
  received_at       TIMESTAMPTZ(3) NOT NULL,
  processed_at      TIMESTAMPTZ(3)
)`,
  `CREATE INDEX IF NOT EXISTS webhook_deliveries_timeline_idx
  ON webhook_deliveries (customer_id, received_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS webhook_deliveries_event_idx
  ON webhook_deliveries (provider, provider_event_id)`,
  `CREATE TABLE IF NOT EXISTS delivery_attempts (
  delivery_id TEXT NOT NULL REFERENCES webhook_deliveries(id),
  attempt_no  INTEGER NOT NULL,
  trigger     TEXT NOT NULL CHECK (trigger IN ('webhook', 'replay')),
  actor_id    TEXT,
  started_at  TIMESTAMPTZ(3) NOT NULL,
  finished_at TIMESTAMPTZ(3),
  outcome     TEXT,
  error       TEXT,
  PRIMARY KEY (delivery_id, attempt_no)
)`,
  // The idempotency ledger. A provider event's side effects commit in the same
  // transaction as its row here, so they happen at most once per event id no
  // matter how many deliveries or replays carry it.
  `CREATE TABLE IF NOT EXISTS processed_events (
  provider          TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  delivery_id       TEXT NOT NULL REFERENCES webhook_deliveries(id),
  processed_at      TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY (provider, provider_event_id)
)`,
  `CREATE TABLE IF NOT EXISTS api_calls (
  id              TEXT PRIMARY KEY,
  customer_id     TEXT NOT NULL REFERENCES customers(id),
  connection_id   TEXT REFERENCES connections(id),
  provider        TEXT NOT NULL,
  method          TEXT NOT NULL,
  url             TEXT NOT NULL,
  status_code     INTEGER,
  duration_ms     INTEGER NOT NULL,
  request_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_body   JSONB,
  error           TEXT,
  occurred_at     TIMESTAMPTZ(3) NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS api_calls_timeline_idx
  ON api_calls (customer_id, occurred_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS sync_jobs (
  id                  TEXT PRIMARY KEY,
  customer_id         TEXT NOT NULL REFERENCES customers(id),
  connection_id       TEXT REFERENCES connections(id),
  provider            TEXT NOT NULL,
  kind                TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  records_processed   INTEGER NOT NULL DEFAULT 0,
  error               TEXT,
  trigger_delivery_id TEXT REFERENCES webhook_deliveries(id),
  created_at          TIMESTAMPTZ(3) NOT NULL,
  finished_at         TIMESTAMPTZ(3)
)`,
  `CREATE INDEX IF NOT EXISTS sync_jobs_timeline_idx
  ON sync_jobs (customer_id, created_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  updated_by TEXT
)`,
  `CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ(3) NOT NULL,
  actor_id    TEXT,
  actor_role  TEXT,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   TEXT,
  outcome     TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb
)`,
  // Append-only is enforced by the database, not just by the absence of an
  // UPDATE in the code: any UPDATE, DELETE or TRUNCATE raises.
  `CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log`,
  `CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable()`,
  `DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log`,
  `CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable()`,
];

export async function migrate(db: Queryable): Promise<void> {
  for (const statement of SCHEMA_STATEMENTS) {
    await db.query(statement);
  }
}

/** Drops everything, for the seed script's `--reset`. Never called by the server. */
export async function dropAll(db: Queryable): Promise<void> {
  await db.query(`DROP TABLE IF EXISTS
    audit_log, settings, sync_jobs, api_calls, processed_events, delivery_attempts,
    webhook_deliveries, connections, customers, users CASCADE`);
  await db.query('DROP FUNCTION IF EXISTS audit_log_immutable() CASCADE');
}
