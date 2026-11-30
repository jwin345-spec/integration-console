import type { AuditEntry, Role } from '../shared/types.js';
import type { Queryable } from './db/types.js';

export interface Actor {
  id: string;
  role: Role;
}

export interface AuditRecord {
  actor: Actor | null;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: string;
  details?: Record<string, unknown>;
  at: Date;
}

/** Appends one entry. The table rejects UPDATE and DELETE at the database level. */
export async function writeAudit(db: Queryable, record: AuditRecord): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (at, actor_id, actor_role, action, target_type, target_id, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      record.at,
      record.actor?.id ?? null,
      record.actor?.role ?? null,
      record.action,
      record.targetType,
      record.targetId,
      record.outcome,
      JSON.stringify(record.details ?? {}),
    ],
  );
}

interface AuditRow {
  id: string | number;
  at: Date;
  actor_id: string | null;
  actor_role: Role | null;
  action: string;
  target_type: string;
  target_id: string | null;
  outcome: string;
  details: unknown;
}

export interface AuditQuery {
  limit: number;
  targetId?: string | undefined;
  action?: string | undefined;
}

export async function listAudit(db: Queryable, query: AuditQuery): Promise<AuditEntry[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT * FROM audit_log
     WHERE ($1::text IS NULL OR target_id = $1) AND ($2::text IS NULL OR action = $2)
     ORDER BY id DESC LIMIT $3`,
    [query.targetId ?? null, query.action ?? null, query.limit],
  );
  return rows.map((r) => ({
    id: String(r.id),
    at: new Date(r.at).toISOString(),
    actorId: r.actor_id,
    actorRole: r.actor_role,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    outcome: r.outcome,
    details: r.details,
  }));
}
