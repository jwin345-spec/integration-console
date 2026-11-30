import { describe, expect, it } from 'vitest';
import { isSensitiveKey, REDACTED, redact, redactString } from '../src/server/redaction.js';

describe('isSensitiveKey', () => {
  it.each([
    'authorization',
    'Authorization',
    'X-Api-Key',
    'api_key',
    'access_token',
    'refreshToken',
    'client_secret',
    'webhookSecret',
    'Set-Cookie',
    'password',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['token_expires_at', 'tokenType', 'email', 'id', 'secretary', 'scopes'])(
    'leaves %s alone',
    (key) => {
      expect(isSensitiveKey(key)).toBe(false);
    },
  );
});

describe('redactString', () => {
  it('partially masks emails so support can still recognise the domain', () => {
    expect(redactString('Contact maria.lopez@brightwater.example now')).toBe(
      'Contact m***@brightwater.example now',
    );
  });

  it('masks bearer and basic credentials but keeps the scheme', () => {
    expect(redactString('Authorization: Bearer abcDEF123456.xyz')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
    expect(redactString('Basic dXNlcjpwYXNzd29yZA==')).toBe(`Basic ${REDACTED}`);
  });

  it('masks JWTs and provider secret keys embedded in free text', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghijk';
    expect(redactString(`token=${jwt}`)).toBe(`token=${REDACTED}`);
    // Assembled at runtime so the fixture never looks like a real key to secret scanners.
    const stripeKey = ['sk', 'live', 'FAKEKEYFORTESTS0001'].join('_');
    expect(redactString(`used ${stripeKey}`)).toBe(`used ${REDACTED}`);
  });

  it('returns strings without sensitive content unchanged', () => {
    expect(redactString('invoice in_123 paid')).toBe('invoice in_123 paid');
  });
});

describe('redact', () => {
  const input = {
    headers: { Authorization: 'Bearer live-token-123456', 'content-type': 'application/json' },
    data: {
      object: {
        id: 'cus_1',
        email: 'ops@tidewell.example',
        tokens: [{ access_token: 'a1', expires_in: 3600 }],
        nested: [{ note: 'reach me at dev@quill.example' }],
      },
    },
    token_expires_at: '2026-12-01T00:00:00Z',
    empty_secret: '',
  };

  it('masks by key and by value, recursing into objects and arrays', () => {
    const { value } = redact(input);
    expect(value).toEqual({
      headers: { Authorization: REDACTED, 'content-type': 'application/json' },
      data: {
        object: {
          id: 'cus_1',
          email: 'o***@tidewell.example',
          tokens: REDACTED,
          nested: [{ note: 'reach me at d***@quill.example' }],
        },
      },
      token_expires_at: '2026-12-01T00:00:00Z',
      empty_secret: '',
    });
  });

  it('reports each masked JSON path', () => {
    expect(redact(input).paths.sort()).toEqual(
      [
        '$.data.object.email',
        '$.data.object.nested[0].note',
        '$.data.object.tokens',
        '$.headers.Authorization',
      ].sort(),
    );
  });

  it('never mutates its input', () => {
    const copy = structuredClone(input);
    redact(input);
    expect(input).toEqual(copy);
  });

  it('survives cycles and pathological depth', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    expect(redact(cyclic).value).toEqual({ name: 'loop', self: '[CIRCULAR]' });

    let deep: unknown = 'bottom';
    for (let i = 0; i < 50; i += 1) deep = { child: deep };
    expect(JSON.stringify(redact(deep).value)).toContain('[TRUNCATED]');
  });

  it('redacts a shared (non-cyclic) object at every place it appears', () => {
    const shared = { password: 'hunter2' };
    expect(redact({ a: shared, b: shared }).value).toEqual({
      a: { password: REDACTED },
      b: { password: REDACTED },
    });
  });

  it('passes primitives through', () => {
    expect(redact(42).value).toBe(42);
    expect(redact(null).value).toBeNull();
  });
});
