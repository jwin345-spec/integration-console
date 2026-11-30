import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A compact signed session token: `base64url(json).base64url(hmac)`. The same
 * string travels as a bearer token or inside an HttpOnly cookie. It carries
 * only the user id and expiry; the role is looked up on every request so a
 * demotion or a disabled account takes effect immediately.
 */
export interface SessionClaims {
  sub: string;
  exp: number;
}

export const SESSION_COOKIE = 'ic_session';

function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

export function issueSessionToken(
  userId: string,
  secret: string,
  now: Date,
  ttlSeconds: number,
): string {
  const claims: SessionClaims = { sub: userId, exp: Math.floor(now.getTime() / 1000) + ttlSeconds };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

/** Returns the claims, or `null` for anything malformed, forged or expired. */
export function verifySessionToken(token: string, secret: string, now: Date): SessionClaims | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(sign(body, secret), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (
    typeof claims !== 'object' ||
    claims === null ||
    typeof (claims as SessionClaims).sub !== 'string' ||
    typeof (claims as SessionClaims).exp !== 'number'
  ) {
    return null;
  }
  const { sub, exp } = claims as SessionClaims;
  if (exp * 1000 <= now.getTime()) return null;
  return { sub, exp };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

export function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}
