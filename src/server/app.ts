import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  PROVIDERS,
  TIMELINE_KINDS,
  TIMELINE_STATUSES,
  type Provider,
  type User,
} from '../shared/types.js';
import { type Actor, listAudit, writeAudit } from './audit.js';
import { can, type Permission } from './auth/rbac.js';
import {
  issueSessionToken,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  verifySessionToken,
} from './auth/session.js';
import { type Clock, systemClock } from './clock.js';
import type { Db } from './db/types.js';
import { HttpError, notFound } from './errors.js';
import { getCustomer, searchCustomers } from './services/customers.js';
import { getDelivery, replayDelivery } from './services/deliveries.js';
import type { EventHandler } from './services/handlers.js';
import { DeliveryProcessor } from './services/processor.js';
import { getSettings, settingsPatchSchema, updateSettings } from './services/settings.js';
import { getTimeline } from './services/timeline.js';
import { getTokenHealth } from './services/token-health.js';
import { ingestWebhook } from './services/webhooks.js';

export interface AppOptions {
  db: Db;
  sessionSecret: string;
  webhookSecrets: Partial<Record<Provider, string>>;
  clock?: Clock;
  handler?: EventHandler;
  leaseMs?: number;
  sessionTtlSeconds?: number;
  /** Enables passwordless login as any seeded user. Demo only. */
  demoLogin?: boolean;
  secureCookies?: boolean;
  /** Built web UI to serve, if present. */
  staticDir?: string;
  logger?: boolean;
}

/** Cookie-authenticated mutations must carry this header (a cheap CSRF guard). */
export const CSRF_HEADER = 'x-console-csrf';

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  role: User['role'];
  disabled: boolean;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  role: r.role,
});

const csvOf = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',').filter(Boolean) : undefined))
    .pipe(z.array(z.enum(values)).optional());

const timelineQuerySchema = z.object({
  status: csvOf(TIMELINE_STATUSES),
  provider: csvOf(PROVIDERS),
  kind: csvOf(TIMELINE_KINDS),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const idParams = z.object({ id: z.string().min(1).max(64) });

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { db } = options;
  const clock = options.clock ?? systemClock;
  const ttl = options.sessionTtlSeconds ?? 8 * 3600;
  const processor = new DeliveryProcessor({
    db,
    clock,
    ...(options.handler ? { handler: options.handler } : {}),
    ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
  });

  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 1_048_576 });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send({ error: error.code, message: error.message });
    }
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: 'validation_failed',
        message: error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return reply.status(status).send({ error: 'bad_request', message: (error as Error).message });
    }
    request.log.error(error);
    return reply.status(500).send({ error: 'internal', message: 'Internal server error' });
  });

  /** Resolves the caller from a bearer token or the session cookie. */
  async function authenticate(
    request: FastifyRequest,
  ): Promise<{ user: User; via: 'bearer' | 'cookie' }> {
    const header = request.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    const token = bearer ?? readCookie(request.headers.cookie, SESSION_COOKIE);
    const claims = token ? verifySessionToken(token, options.sessionSecret, clock()) : null;
    if (!claims) throw new HttpError(401, 'unauthenticated', 'Sign in required');
    const { rows } = await db.query<UserRow>('SELECT * FROM users WHERE id = $1', [claims.sub]);
    const row = rows[0];
    if (!row || row.disabled)
      throw new HttpError(401, 'unauthenticated', 'Session is no longer valid');
    return { user: toUser(row), via: bearer ? 'bearer' : 'cookie' };
  }

  interface AuditTarget {
    action: string;
    targetType: string;
    targetId: string | null;
  }

  /**
   * Authenticates and authorizes. For mutating routes pass `audit`: a refused
   * attempt is then recorded too, so probing for privileges leaves a trail.
   */
  async function guard(
    request: FastifyRequest,
    permission: Permission,
    audit?: AuditTarget,
  ): Promise<Actor> {
    const { user, via } = await authenticate(request);
    const actor: Actor = { id: user.id, role: user.role };
    if (audit && via === 'cookie' && request.headers[CSRF_HEADER] !== '1') {
      throw new HttpError(403, 'csrf', `Missing ${CSRF_HEADER} header`);
    }
    if (!can(user.role, permission)) {
      if (audit) {
        await writeAudit(db, {
          ...audit,
          actor,
          outcome: 'forbidden',
          details: { permission },
          at: clock(),
        });
      }
      throw new HttpError(403, 'forbidden', `Role ${user.role} cannot ${permission}`);
    }
    return actor;
  }

  app.get('/healthz', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  // --- session -------------------------------------------------------------

  app.get('/api/session/demo-users', async () => {
    if (!options.demoLogin) throw notFound('Route');
    const { rows } = await db.query<UserRow>(
      `SELECT * FROM users WHERE NOT disabled
       ORDER BY CASE role WHEN 'viewer' THEN 0 WHEN 'support' THEN 1 ELSE 2 END, username`,
    );
    return rows.map(toUser);
  });

  app.post('/api/session', async (request, reply) => {
    if (!options.demoLogin) throw notFound('Route');
    const { username } = z.object({ username: z.string().min(1).max(64) }).parse(request.body);
    const { rows } = await db.query<UserRow>('SELECT * FROM users WHERE username = $1', [username]);
    const row = rows[0];
    if (!row || row.disabled) throw new HttpError(401, 'unauthenticated', 'Unknown user');
    const user = toUser(row);
    const now = clock();
    const token = issueSessionToken(user.id, options.sessionSecret, now, ttl);
    await writeAudit(db, {
      actor: { id: user.id, role: user.role },
      action: 'session.login',
      targetType: 'user',
      targetId: user.id,
      outcome: 'ok',
      details: { method: 'demo' },
      at: now,
    });
    void reply.header('set-cookie', sessionCookie(token, ttl, options.secureCookies ?? false));
    return { token, user, expiresAt: new Date(now.getTime() + ttl * 1000).toISOString() };
  });

  app.delete('/api/session', async (request, reply) => {
    const { user } = await authenticate(request);
    await writeAudit(db, {
      actor: { id: user.id, role: user.role },
      action: 'session.logout',
      targetType: 'user',
      targetId: user.id,
      outcome: 'ok',
      at: clock(),
    });
    void reply.header('set-cookie', sessionCookie('', 0, options.secureCookies ?? false));
    return reply.status(204).send();
  });

  app.get('/api/me', async (request) => (await authenticate(request)).user);

  // --- customers and timeline -----------------------------------------------

  app.get('/api/customers', async (request) => {
    await guard(request, 'customers.read');
    const { q, limit } = z
      .object({
        q: z.string().max(200).default(''),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      })
      .parse(request.query);
    return searchCustomers(db, q, limit);
  });

  app.get('/api/customers/:id', async (request) => {
    await guard(request, 'customers.read');
    const { id } = idParams.parse(request.params);
    const customer = await getCustomer(db, id);
    if (!customer) throw notFound('Customer');
    return customer;
  });

  app.get('/api/customers/:id/timeline', async (request) => {
    await guard(request, 'timeline.read');
    const { id } = idParams.parse(request.params);
    const q = timelineQuerySchema.parse(request.query);
    return getTimeline(db, {
      customerId: id,
      statuses: q.status,
      providers: q.provider,
      kinds: q.kind,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      cursor: q.cursor,
      limit: q.limit,
    });
  });

  // --- deliveries ------------------------------------------------------------

  app.get('/api/deliveries/:id', async (request) => {
    await guard(request, 'deliveries.read');
    const { id } = idParams.parse(request.params);
    const delivery = await getDelivery(db, id, { reveal: false });
    if (!delivery) throw notFound('Delivery');
    return delivery;
  });

  app.post('/api/deliveries/:id/reveal', async (request) => {
    const { id } = idParams.parse(request.params);
    const actor = await guard(request, 'payload.reveal', {
      action: 'payload.reveal',
      targetType: 'webhook_delivery',
      targetId: id,
    });
    const { reason } = z
      .object({ reason: z.string().trim().min(3).max(500) })
      .parse(request.body ?? {});
    const delivery = await getDelivery(db, id, { reveal: true });
    if (!delivery) throw notFound('Delivery');
    await writeAudit(db, {
      actor,
      action: 'payload.reveal',
      targetType: 'webhook_delivery',
      targetId: id,
      outcome: 'ok',
      details: { reason },
      at: clock(),
    });
    return delivery;
  });

  app.post('/api/deliveries/:id/replay', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const actor = await guard(request, 'deliveries.replay', {
      action: 'delivery.replay',
      targetType: 'webhook_delivery',
      targetId: id,
    });
    const result = await replayDelivery({ db, processor, clock }, id, actor);
    const status =
      result.outcome === 'not_found'
        ? 404
        : result.outcome === 'processed' ||
            result.outcome === 'failed' ||
            result.outcome === 'duplicate'
          ? 200
          : 409;
    return reply.status(status).send(result);
  });

  // --- token health, settings, audit ----------------------------------------

  app.get('/api/token-health', async (request) => {
    await guard(request, 'token_health.read');
    const settings = await getSettings(db);
    const { withinDays } = z
      .object({
        withinDays: z.coerce.number().int().min(0).max(365).default(settings.tokenHealthWindowDays),
      })
      .parse(request.query);
    return getTokenHealth(db, clock(), withinDays);
  });

  app.get('/api/settings', async (request) => {
    await guard(request, 'settings.read');
    return getSettings(db);
  });

  app.patch('/api/settings', async (request) => {
    const actor = await guard(request, 'settings.write', {
      action: 'settings.update',
      targetType: 'settings',
      targetId: null,
    });
    const patch = settingsPatchSchema.parse(request.body);
    const now = clock();
    return db.transaction(async (tx) => {
      const change = await updateSettings(tx, patch, actor.id, now);
      await writeAudit(tx, {
        actor,
        action: 'settings.update',
        targetType: 'settings',
        targetId: null,
        outcome: 'ok',
        details: { before: change.before, after: change.after },
        at: now,
      });
      return change.after;
    });
  });

  app.get('/api/audit', async (request) => {
    await guard(request, 'audit.read');
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        targetId: z.string().max(64).optional(),
        action: z.string().max(64).optional(),
      })
      .parse(request.query);
    return listAudit(db, q);
  });

  // --- webhook intake (raw body needed for signature verification) -----------

  await app.register((scope, _opts, done) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });
    scope.post('/webhooks/:provider', async (request, reply) => {
      const { provider } = z.object({ provider: z.enum(PROVIDERS) }).parse(request.params);
      if (typeof request.body !== 'string') {
        throw new HttpError(415, 'unsupported_media_type', 'Send application/json');
      }
      const result = await ingestWebhook(
        { db, processor, clock, webhookSecrets: options.webhookSecrets },
        provider,
        request.body,
        request.headers,
      );
      // Verified deliveries are acknowledged even if processing failed: the
      // failure is recorded and replayable here, so provider retry storms add
      // nothing. Unverified ones get 401 so a misconfigured secret is visible
      // on the provider's side too.
      return reply.status(result.outcome === 'rejected' ? 401 : 202).send(result);
    });
    done();
  });

  // --- static UI -------------------------------------------------------------

  if (options.staticDir && existsSync(options.staticDir)) {
    await app.register(fastifyStatic, { root: options.staticDir, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not_found', message: 'Route not found' });
    });
  }

  return app;
}
