# integration-console

An internal operations console for third-party integrations. Support staff can answer "why didn't this sync?" without asking an engineer: they get a per-customer timeline, safe webhook replay, token health, role-based access, redaction and an append-only audit log.

TypeScript throughout: a Fastify API on PostgreSQL and a React 19 + Vite UI.

## Why it exists

Products that integrate with Stripe, HubSpot, Shopify or Slack collect a lot of half-visible state: webhooks that came in but failed, outbound API calls that hit 401s, sync jobs that silently did nothing, and OAuth tokens that expired over a weekend. When a customer reports missing data, the answer is usually spread over three tables and a log search, so support ends up asking an engineer.

This project builds the tool that removes that step, and handles the parts that are easy to get wrong:

- Replay has to be safe. A support agent double-clicking "Replay" must never charge, email or sync twice.
- Payloads hold secrets and personal data, so support should see a masked view by default, and every unmasking should be recorded.
- Who did what has to be provable afterwards.

## Features

- **Customer timeline.** Webhook deliveries, outbound API calls and sync jobs merged newest first, with filters for status, provider, type and time range. Uses keyset (cursor) pagination.
- **Safe replay.** A failed delivery is re-run through the same handler that production uses. Idempotency is keyed on the provider event id. Each replay records a new attempt and an audit entry. Concurrent replays process once.
- **Webhook intake.** HMAC signatures with a timestamp (`t=…,v1=…`) are checked against a 5-minute tolerance. Unverified deliveries are stored as `rejected` so support can see them, but they are never processed.
- **Token health.** Lists connections whose tokens expire within N days, are already expired or are failing to refresh, with a summary per provider.
- **RBAC.** `viewer` < `support` < `admin`. Replay needs support or above. Revealing payloads and changing settings need admin.
- **Sessions.** An HMAC-signed token sent as a bearer token or an HttpOnly `SameSite=Strict` cookie. Cookie-authenticated mutations also need a CSRF header.
- **Audit log.** Every mutating action is recorded, including refused attempts. The database itself rejects `UPDATE`, `DELETE` and `TRUNCATE` on the table.
- **Redaction.** Tokens, authorization headers, API keys, passwords, JWTs and provider secret keys are masked by default. Email addresses are partly masked (`m***@domain`). Admins can reveal a payload if they give a reason, and that is audited.
- **UI.** Customer search, timeline with status chips, a delivery drawer (focus-trapped dialog with Esc to close) that shows the redacted payload, a Replay button, and pages for token health, audit and settings. Status is shown with an icon and text as well as colour. Supports dark mode.
- **Demo data.** A deterministic seed with eight fictional companies (all emails use the reserved `.example` domain).

## Architecture

```mermaid
flowchart LR
  P[Provider webhooks] -->|POST /webhooks/:provider| I[Intake: verify HMAC, store]
  UI[React UI] -->|/api/*| API[Fastify routes]
  API --> G[guard: session + RBAC + CSRF]
  G --> S[Services]
  I --> DP
  S -->|replay| DP[DeliveryProcessor]
  S --> TL[Timeline: UNION ALL + keyset]
  S --> TH[Token health]
  S --> R[Redaction]
  S --> AU[(audit_log, append-only)]
  DP -->|1. claim CAS| DB[(PostgreSQL / PGlite)]
  DP -->|2. tx: processed_events + handler + fenced status| DB
  TL --> DB
```

`DeliveryProcessor.process()` is the only code path that applies a delivery. It is used by both the intake route and the replay route:

1. **Claim.** One `UPDATE … WHERE processing_status IN ('received','failed') … RETURNING` sets the delivery to `processing`, increments `attempts` and sets a lease (`claimed_until`). A second concurrent caller matches no row and gets `in_progress` without doing any work. If a processor crashes, its lease expires and the delivery can be claimed again.
2. **Apply.** One transaction inserts `(provider, provider_event_id)` into `processed_events` with `ON CONFLICT DO NOTHING`, runs the handler and marks the delivery processed. If the provider sent the same event twice as separate deliveries, the insert conflicts and the delivery is recorded as `duplicate` with no side effects. If the handler throws, everything rolls back, the ledger row included, so the event stays retryable.
3. **Fence.** The final status write is conditioned on the claimed attempt number. If the lease ran out and another processor took over, the late transaction rolls back and does not commit effects a second time.

## Key design decisions and trade-offs

- **Two idempotency layers, not one.** The claim stops wasted concurrent work on one delivery, such as a double-click. The `processed_events` ledger stops duplicate effects across different deliveries of the same event, such as provider retries. Either layer alone leaves a gap.
- **Status is normalised in SQL.** Each source maps its own statuses to `ok / failed / pending` inside the `UNION ALL`. Filters and the keyset condition then run in the database, so a page never needs over-fetching and filtering in memory.
- **The keyset is `(occurred_at, kind, id)`, and timestamps are `TIMESTAMPTZ(3)`.** The tie-break makes the order total, so rows that share a millisecond are never skipped or repeated at a page boundary. Millisecond precision matches a JavaScript `Date`, so a cursor round-trips exactly. A cursor also carries a fingerprint of its filters and is rejected if the filters change.
- **The role is looked up on every request, not stored in the token.** This costs one indexed query per request. In exchange, a demotion or a disabled account takes effect at once.
- **Redaction happens on output, and the stored data stays raw.** Support can get the original back through an audited reveal, and redaction rules can change without a data migration. The cost is that raw secrets sit in the database, so the database still needs access control. A stricter deployment would encrypt payload columns or drop secrets at intake.
- **Verified deliveries return 202 even when processing fails.** The failure is recorded and can be replayed here, so a provider retry would add nothing. Unverified deliveries return 401, so a rotated secret also shows up on the provider's dashboard.
- **PGlite for tests and the local demo.** The SQL is the same as on PostgreSQL. PGlite is a single connection, though, so the real cross-session races (row locks, unique-key waits) are tested separately against PostgreSQL 17 in CI.

## Quickstart

Requires Node 20.19+ (or 22.12+). PostgreSQL is optional: without `DATABASE_URL` the server uses an on-disk PGlite database in `.data/`.

```bash
npm install
npm run seed      # resets the database and loads fictional demo data
npm run dev       # API on :4100, UI on http://127.0.0.1:5173
```

Sign in as `vera.viewer`, `sam.support` or `ada.admin`. Demo login is passwordless and turned off when `NODE_ENV=production`.

Things to try:

- Open **Tidewell Logistics**. Its HubSpot connection is `refresh_failed`, and its failed deliveries say why (the customer must reconnect). Replaying them fails again, with the same reason.
- Replay a failed Slack delivery from the same customer. It succeeds, a new `incremental:*` sync job appears on the timeline, and a second click returns "already processed".
- On **Token health**, change the window and watch connections move between healthy and expiring.

Production-style run on PostgreSQL:

```bash
npm run build
DATABASE_URL=postgres://… SESSION_SECRET=… NODE_ENV=production npm start   # serves the API and the built UI
```

Send a signed test webhook (demo secret):

```bash
BODY='{"id":"evt_1","type":"customer.updated","account":"acct_brightwater_stripe","data":{"object":{"id":"cus_x","object":"customer"}}}'
SIG=$(node -e 'const c=require("crypto"),t=Math.floor(Date.now()/1e3);console.log(`t=${t},v1=${c.createHmac("sha256","demo-stripe-signing-secret").update(t+"."+process.argv[1]).digest("hex")}`)' "$BODY")
curl -X POST localhost:4100/webhooks/stripe -H 'content-type: application/json' -H "x-console-signature: $SIG" -d "$BODY"
```

## Running tests

```bash
npm test            # API tests on PGlite + UI component tests (jsdom)
npm run lint        # ESLint (strict type-checked) + Prettier
npm run typecheck   # server and web projects
TEST_DATABASE_URL=postgres://… npx vitest run test/postgres.integration.test.ts
```

What the tests cover:

- **Timeline:** merge order across the three sources, and status normalisation. Pagination with seven rows sharing one timestamp across page boundaries. Stability when rows are inserted mid-paging. Every filter, alone and combined. Cursor-filter mismatch and malformed cursors.
- **Processor:** six concurrent replays run the handler exactly once. Event-id dedupe across deliveries. Rollback of the ledger and side effects when the handler throws. Lease expiry and recovery. Fencing when a claim is taken over. Attempt limits. Unverified deliveries.
- **RBAC:** the full role × permission matrix, plus HTTP checks for each protected route and role. Refused mutations are audited.
- **HTTP via `fastify.inject`:** cookie and bearer sessions, CSRF, role changes applied immediately, replay status codes, a burst of concurrent HTTP replays, reveal with reason and audit, before/after audit of settings changes, and the append-only trigger. Webhook signature cases: valid, wrong secret, stale, tampered, missing.
- **Redaction:** key and value rules, path reporting, no mutation of the input, cycles and depth.
- **UI (`@testing-library/react`):** the redacted drawer, a double-click on Replay sends one request, Replay is disabled with an explanation when it isn't allowed, Esc closes the drawer, the admin reveal flow, and the token-health table.

## Project layout

```
src/shared/types.ts          types shared by API and UI (import-free)
src/server/app.ts            Fastify app: auth guard, routes, error handling, static UI
src/server/db/               Db interface, pg.Pool and PGlite adapters, schema
src/server/services/         processor, handlers, timeline, token health, deliveries,
                             webhook intake and signatures, settings, customers
src/server/auth/             signed session tokens, RBAC permission table
src/server/redaction.ts      masking rules
src/server/audit.ts          append-only audit writes and reads
src/server/seed/demo.ts      deterministic fictional demo data (scripts/seed.ts runs it)
web/src/                     React UI (pages, DeliveryDrawer, StatusChip, API client)
test/                        API tests (PGlite) and the optional PostgreSQL suite
web/test/                    UI component tests
```

## Limitations and what's not done

- Demo login is passwordless. A real deployment would put SSO (OIDC) in front and map groups to roles. Users and roles are managed in the database, and there is no UI for them.
- Provider handling is deliberately generic: one signature scheme and one handler that schedules an incremental sync. Real providers each have their own signature formats and event semantics.
- Sync jobs are recorded but not executed. There is no worker in this repo. A queue such as `flowqueue` would run them.
- Replay is per delivery. There is no bulk "replay all failed for this customer" action yet.
- The token-health page reports problems but does not trigger a token refresh or notify anyone.
- Redaction is pattern based, so it can miss PII in unusual shapes (names, addresses, free text). The reveal path and audit trail exist partly because of this.
- PGlite tests cannot reproduce true multi-session contention. That is covered only by the PostgreSQL suite in CI.

## License

MIT, see [LICENSE](LICENSE).
