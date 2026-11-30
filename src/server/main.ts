import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/open.js';
import { migrate } from './db/schema.js';

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.pgliteDir);
await migrate(db);

const app = await buildApp({
  db,
  sessionSecret: config.sessionSecret,
  webhookSecrets: config.webhookSecrets,
  demoLogin: config.demoLogin,
  secureCookies: config.secureCookies,
  staticDir: fileURLToPath(new URL('../web', import.meta.url)),
  logger: true,
});

const shutdown = async () => {
  await app.close();
  await db.close();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

await app.listen({ port: config.port, host: config.host });
