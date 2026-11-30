import { z } from 'zod';
import type { Settings } from '../../shared/types.js';
import type { Queryable } from '../db/types.js';

export const DEFAULT_SETTINGS: Settings = {
  replayEnabled: true,
  maxReplayAttempts: 10,
  tokenHealthWindowDays: 7,
};

export const settingsPatchSchema = z
  .object({
    replayEnabled: z.boolean(),
    maxReplayAttempts: z.number().int().min(1).max(100),
    tokenHealthWindowDays: z.number().int().min(1).max(90),
  })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: 'Empty settings patch' });

export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export async function getSettings(db: Queryable): Promise<Settings> {
  const { rows } = await db.query<{ key: string; value: unknown }>(
    'SELECT key, value FROM settings',
  );
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  // Unknown or malformed stored values fall back to defaults instead of
  // breaking every request.
  const parsed = settingsPatchSchema.safeParse(
    Object.fromEntries(Object.entries(stored).filter(([k]) => k in DEFAULT_SETTINGS)),
  );
  const overrides = parsed.success
    ? Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined))
    : {};
  return { ...DEFAULT_SETTINGS, ...overrides };
}

/** Writes the patch and returns `{ before, after }` for the audit entry. */
export async function updateSettings(
  db: Queryable,
  patch: SettingsPatch,
  actorId: string,
  now: Date,
): Promise<{ before: Settings; after: Settings }> {
  const before = await getSettings(db);
  for (const [key, value] of Object.entries(patch)) {
    await db.query(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at,
         updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), now, actorId],
    );
  }
  return { before, after: await getSettings(db) };
}
