import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SignatureStatus } from '../../shared/types.js';

export const SIGNATURE_HEADER = 'x-console-signature';
const TOLERANCE_SECONDS = 300;

/**
 * Stripe-style signature: `t=<unix seconds>,v1=<hex hmac-sha256 of "t.body">`.
 * Signing the timestamp with the body stops an attacker replaying an old,
 * validly signed request outside the tolerance window.
 */
export function signPayload(rawBody: string, secret: string, now: Date): string {
  const t = Math.floor(now.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  now: Date,
): SignatureStatus {
  if (!header) return 'missing';
  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const eq = kv.indexOf('=');
      return [kv.slice(0, eq).trim(), kv.slice(eq + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const given = parts.v1;
  if (!Number.isInteger(t) || typeof given !== 'string' || !/^[0-9a-f]{64}$/.test(given)) {
    return 'invalid';
  }
  if (Math.abs(now.getTime() / 1000 - t) > TOLERANCE_SECONDS) return 'invalid';
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex')) ? 'valid' : 'invalid';
}
