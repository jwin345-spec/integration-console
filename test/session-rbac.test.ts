import { describe, expect, it } from 'vitest';
import { can, PERMISSIONS, type Permission } from '../src/server/auth/rbac.js';
import {
  issueSessionToken,
  readCookie,
  sessionCookie,
  verifySessionToken,
} from '../src/server/auth/session.js';
import { ROLES } from '../src/shared/types.js';

const SECRET = 'unit-test-secret-0123456789';
const now = new Date('2026-11-20T12:00:00Z');

describe('session tokens', () => {
  it('round-trips the user id', () => {
    const token = issueSessionToken('usr_1', SECRET, now, 3600);
    expect(verifySessionToken(token, SECRET, now)?.sub).toBe('usr_1');
  });

  it('rejects expired tokens', () => {
    const token = issueSessionToken('usr_1', SECRET, now, 60);
    expect(verifySessionToken(token, SECRET, new Date(now.getTime() + 60_000))).toBeNull();
  });

  it('rejects a token signed with another secret or with a tampered body', () => {
    const token = issueSessionToken('usr_1', SECRET, now, 3600);
    expect(verifySessionToken(token, 'another-secret-0123456789', now)).toBeNull();
    const sig = token.split('.')[1];
    const forged = Buffer.from(JSON.stringify({ sub: 'usr_admin', exp: 9e9 })).toString(
      'base64url',
    );
    expect(verifySessionToken(`${forged}.${sig}`, SECRET, now)).toBeNull();
  });

  it.each(['', 'abc', 'a.b.c', '.sig', 'body.'])('rejects malformed token %j', (token) => {
    expect(verifySessionToken(token, SECRET, now)).toBeNull();
  });

  it('builds and parses an HttpOnly SameSite=Strict cookie', () => {
    const cookie = sessionCookie('tok.en', 60, true);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Secure');
    expect(readCookie('a=1; ic_session=tok.en; b=2', 'ic_session')).toBe('tok.en');
    expect(readCookie(undefined, 'ic_session')).toBeUndefined();
  });
});

describe('RBAC matrix', () => {
  const expected: Record<Permission, readonly string[]> = {
    'customers.read': ['viewer', 'support', 'admin'],
    'timeline.read': ['viewer', 'support', 'admin'],
    'deliveries.read': ['viewer', 'support', 'admin'],
    'token_health.read': ['viewer', 'support', 'admin'],
    'settings.read': ['viewer', 'support', 'admin'],
    'deliveries.replay': ['support', 'admin'],
    'audit.read': ['support', 'admin'],
    'payload.reveal': ['admin'],
    'settings.write': ['admin'],
  };

  it('covers every permission', () => {
    expect(Object.keys(expected).sort()).toEqual(Object.keys(PERMISSIONS).sort());
  });

  for (const permission of Object.keys(expected) as Permission[]) {
    for (const role of ROLES) {
      const allowed = expected[permission].includes(role);
      it(`${role} ${allowed ? 'can' : 'cannot'} ${permission}`, () => {
        expect(can(role, permission)).toBe(allowed);
      });
    }
  }
});
