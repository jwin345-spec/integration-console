import { type SyntheticEvent, type JSX, useState } from 'react';
import type { Settings, User } from '../../../src/shared/types';
import { StatusChip, toneFor } from '../components/StatusChip';
import { atLeast, useApi, useUser } from '../context';
import { formatTime } from '../format';
import { useLoad } from '../hooks';

export function AuditPage(): JSX.Element {
  const api = useApi();
  const entries = useLoad(() => api.audit(), 'audit');
  return (
    <section aria-labelledby="audit-title">
      <h1 id="audit-title">Audit log</h1>
      <p className="hint">Append-only: the database rejects updates and deletes on this table.</p>
      {entries.error && <p role="alert">{entries.error.message}</p>}
      <table>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Who</th>
            <th scope="col">Action</th>
            <th scope="col">Target</th>
            <th scope="col">Outcome</th>
          </tr>
        </thead>
        <tbody>
          {entries.data?.map((e) => (
            <tr key={e.id}>
              <td>{formatTime(e.at)}</td>
              <td>
                {e.actorId ?? 'system'}{' '}
                {e.actorRole && <span className="hint">({e.actorRole})</span>}
              </td>
              <td>
                <code>{e.action}</code>
              </td>
              <td>
                <code>{e.targetId ?? e.targetType}</code>
              </td>
              <td>
                <StatusChip
                  tone={e.outcome === 'ok' ? 'ok' : toneFor(e.outcome)}
                  label={e.outcome}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function SettingsForm({
  initial,
  editable,
}: {
  initial: Settings;
  editable: boolean;
}): JSX.Element {
  const api = useApi();
  const [draft, setDraft] = useState(initial);
  const [message, setMessage] = useState<string | null>(null);

  async function save(e: SyntheticEvent) {
    e.preventDefault();
    try {
      setDraft(await api.updateSettings(draft));
      setMessage('Saved. The change is in the audit log.');
    } catch (err) {
      setMessage(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return (
    <form className="settings" onSubmit={(e) => void save(e)}>
      <fieldset disabled={!editable}>
        <legend>Replay and token health</legend>
        <label>
          <input
            type="checkbox"
            checked={draft.replayEnabled}
            onChange={(e) => {
              setDraft({ ...draft, replayEnabled: e.target.checked });
            }}
          />{' '}
          Replay enabled
        </label>
        <label>
          Max attempts per delivery
          <input
            type="number"
            min={1}
            max={100}
            value={draft.maxReplayAttempts}
            onChange={(e) => {
              setDraft({ ...draft, maxReplayAttempts: Number(e.target.value) });
            }}
          />
        </label>
        <label>
          Default token-health window (days)
          <input
            type="number"
            min={1}
            max={90}
            value={draft.tokenHealthWindowDays}
            onChange={(e) => {
              setDraft({ ...draft, tokenHealthWindowDays: Number(e.target.value) });
            }}
          />
        </label>
        {editable && <button type="submit">Save settings</button>}
      </fieldset>
      {!editable && <p className="hint">Only admins can change settings.</p>}
      <p role="status" aria-live="polite">
        {message}
      </p>
    </form>
  );
}

export function SettingsPage(): JSX.Element {
  const api = useApi();
  const user = useUser();
  const settings = useLoad(() => api.settings(), 'settings');
  return (
    <section aria-labelledby="settings-title">
      <h1 id="settings-title">Settings</h1>
      {settings.error && <p role="alert">{settings.error.message}</p>}
      {settings.data && <SettingsForm initial={settings.data} editable={atLeast(user, 'admin')} />}
    </section>
  );
}

export function LoginPage({ onLogin }: { onLogin: (user: User) => void }): JSX.Element {
  const api = useApi();
  const users = useLoad(() => api.demoUsers(), 'demo-users');
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="login" aria-labelledby="login-title">
      <h1 id="login-title">Integration Console</h1>
      <p>Demo sign-in. Pick a role to see what it can do.</p>
      {users.error && <p role="alert">Demo login is unavailable: {users.error.message}</p>}
      <ul className="card-list">
        {users.data?.map((u) => (
          <li key={u.id}>
            <button
              type="button"
              className="card"
              onClick={() => {
                api.login(u.username).then(onLogin, (e: unknown) => {
                  setError(e instanceof Error ? e.message : String(e));
                });
              }}
            >
              <strong>{u.displayName}</strong>
              <StatusChip tone="muted" label={u.role} />
            </button>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
