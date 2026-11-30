import { PROVIDERS, type Provider } from '../shared/types.js';

export interface Config {
  port: number;
  host: string;
  databaseUrl: string | undefined;
  pgliteDir: string;
  sessionSecret: string;
  webhookSecrets: Partial<Record<Provider, string>>;
  demoLogin: boolean;
  secureCookies: boolean;
}

const DEV_SESSION_SECRET = 'dev-only-session-secret-change-me';

/** Demo webhook secrets; the seed script signs its sample deliveries with these. */
export const DEMO_WEBHOOK_SECRETS: Record<Provider, string> = {
  stripe: 'demo-stripe-signing-secret',
  hubspot: 'demo-hubspot-signing-secret',
  shopify: 'demo-shopify-signing-secret',
  slack: 'demo-slack-signing-secret',
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  const sessionSecret = env.SESSION_SECRET ?? (production ? undefined : DEV_SESSION_SECRET);
  if (!sessionSecret || sessionSecret.length < 16) {
    throw new Error('SESSION_SECRET must be set (16+ characters) in production');
  }
  const webhookSecrets: Partial<Record<Provider, string>> = {};
  for (const provider of PROVIDERS) {
    const value = env[`WEBHOOK_SECRET_${provider.toUpperCase()}`];
    if (value) webhookSecrets[provider] = value;
    else if (!production) webhookSecrets[provider] = DEMO_WEBHOOK_SECRETS[provider];
  }
  return {
    port: Number(env.PORT ?? 4100),
    host: env.HOST ?? '127.0.0.1',
    databaseUrl: env.DATABASE_URL,
    pgliteDir: env.PGLITE_DIR ?? '.data/console',
    sessionSecret,
    webhookSecrets,
    demoLogin: env.DEMO_LOGIN ? env.DEMO_LOGIN === 'true' : !production,
    secureCookies: production,
  };
}
