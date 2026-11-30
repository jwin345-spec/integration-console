import type { FastifyInstance } from 'fastify';
import { buildApp, type AppOptions } from '../../src/server/app.js';
import type { Db } from '../../src/server/db/types.js';
import { createTestDb, insertConnection, insertCustomer, insertUsers, manualClock } from './db.js';

export const SESSION_SECRET = 'test-session-secret-0123456789';
export const WEBHOOK_SECRET = 'whk-test-secret';

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  clock: ReturnType<typeof manualClock>;
  tokens: { viewer: string; support: string; admin: string };
}

export async function createTestApp(overrides: Partial<AppOptions> = {}): Promise<TestContext> {
  const db = await createTestDb();
  const clock = manualClock();
  await insertUsers(db);
  await insertCustomer(db);
  await insertConnection(db, { account: 'acct_con_1' });
  const app = await buildApp({
    db,
    clock,
    sessionSecret: SESSION_SECRET,
    webhookSecrets: { stripe: WEBHOOK_SECRET },
    demoLogin: true,
    ...overrides,
  });
  const login = async (username: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/session', payload: { username } });
    return (res.json<{ token: string }>()).token;
  };
  const tokens = {
    viewer: await login('vera'),
    support: await login('sam'),
    admin: await login('ada'),
  };
  return { app, db, clock, tokens };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
