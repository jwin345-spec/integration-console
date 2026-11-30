import { randomBytes } from 'node:crypto';

/** Prefixed, URL-safe identifiers (`dlv_3kq9...`) so ids are self-describing in logs. */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}
