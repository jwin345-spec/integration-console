/**
 * Resets the database and loads the fictional demo data.
 *   npm run seed                       # local PGlite at .data/console
 *   DATABASE_URL=postgres://... npm run seed
 */
import { DEMO_WEBHOOK_SECRETS, loadConfig } from '../src/server/config.js';
import { openDb } from '../src/server/db/open.js';
import { dropAll, migrate } from '../src/server/db/schema.js';
import { seedDemo } from '../src/server/seed/demo.js';

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.pgliteDir);
try {
  await dropAll(db);
  await migrate(db);
  const summary = await db.transaction((tx) =>
    seedDemo(tx, { now: new Date(), webhookSecrets: DEMO_WEBHOOK_SECRETS }),
  );
  console.log('Seeded demo data:', summary);
  console.log('Sign in as vera.viewer, sam.support or ada.admin.');
} finally {
  await db.close();
}
