import type { Role } from '../../shared/types.js';

/**
 * Every permission names the lowest role that holds it. Roles are strictly
 * ordered, so "support or above" is a rank comparison rather than a list that
 * can drift out of sync.
 */
export const PERMISSIONS = {
  'customers.read': 'viewer',
  'timeline.read': 'viewer',
  'deliveries.read': 'viewer',
  'token_health.read': 'viewer',
  'settings.read': 'viewer',
  'deliveries.replay': 'support',
  'audit.read': 'support',
  'payload.reveal': 'admin',
  'settings.write': 'admin',
} as const satisfies Record<string, Role>;

export type Permission = keyof typeof PERMISSIONS;

const RANK: Record<Role, number> = { viewer: 0, support: 1, admin: 2 };

export function can(role: Role, permission: Permission): boolean {
  return RANK[role] >= RANK[PERMISSIONS[permission]];
}
