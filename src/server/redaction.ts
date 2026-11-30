/**
 * Masks secrets and PII-ish values in arbitrary JSON before it leaves the API.
 *
 * Two kinds of rule:
 * - key rules: the whole value under a sensitive key is replaced, whatever its
 *   type (`authorization`, `access_token`, `refreshToken`, `X-Api-Key`, ...).
 * - value rules: substrings of any string are masked wherever they appear
 *   (email addresses, bearer credentials, JWTs, provider secret keys), so a
 *   token pasted into an error message or a free-text field is still caught.
 *
 * The input is never mutated, and the result lists every masked JSON path so
 * the UI can say what was hidden.
 */

export const REDACTED = '[REDACTED]';
const MAX_DEPTH = 32;

/** Keys compared after lower-casing and dropping everything but letters and digits. */
const SENSITIVE_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'secret',
  'clientsecret',
  'apikey',
  'xapikey',
  'privatekey',
  'ssn',
  'cardnumber',
]);

/** Suffixes catch the long tail: `accessToken`, `refresh_token`, `webhook_secret`, ... */
const SENSITIVE_SUFFIXES = /(token|tokens|secret|password|apikey)$/;

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEYS.has(normalized) || SENSITIVE_SUFFIXES.test(normalized);
}

const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
const SECRET_KEY = /\b(sk|rk|whsec)_(live|test)?_?[A-Za-z0-9]{8,}/g;

/** Masks sensitive substrings in a single string. */
export function redactString(input: string): string {
  return input
    .replace(JWT, REDACTED)
    .replace(BEARER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(SECRET_KEY, REDACTED)
    .replace(EMAIL, (_m, first: string, domain: string) => `${first}***@${domain}`);
}

export interface RedactionResult<T = unknown> {
  value: T;
  paths: string[];
}

export function redact(input: unknown): RedactionResult {
  const paths: string[] = [];
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string, depth: number): unknown => {
    if (typeof value === 'string') {
      const masked = redactString(value);
      if (masked !== value) paths.push(path);
      return masked;
    }
    if (value === null || typeof value !== 'object') return value;
    if (depth >= MAX_DEPTH) {
      paths.push(path);
      return '[TRUNCATED]';
    }
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value)) {
        const childPath = `${path}.${key}`;
        if (isSensitiveKey(key) && child !== null && child !== undefined && child !== '') {
          out[key] = REDACTED;
          paths.push(childPath);
        } else {
          out[key] = walk(child, childPath, depth + 1);
        }
      }
      return out;
    } finally {
      // Only ancestors count as cycles; the same object reached twice by
      // different paths (a DAG) is legitimate and gets redacted both times.
      seen.delete(value);
    }
  };

  return { value: walk(input, '$', 0), paths };
}

/** Redacts a nullable free-text field such as an error message. */
export function redactNullable(input: string | null): string | null {
  return input === null ? null : redactString(input);
}
