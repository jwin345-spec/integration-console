import { type SyntheticEvent, type JSX, useEffect, useId, useRef, useState } from 'react';
import type { DeliveryDetail, ReplayResult } from '../../../src/shared/types';
import { atLeast, useApi, useUser } from '../context';
import { formatTime } from '../format';
import { useLoad } from '../hooks';
import { StatusChip, toneFor } from './StatusChip';

const REPLAY_MESSAGES: Record<ReplayResult['outcome'], string> = {
  processed: 'Replayed and processed.',
  failed: 'Replay ran but processing failed again.',
  duplicate: 'This event was already handled by another delivery; nothing to do.',
  already_processed: 'Already processed; nothing was replayed.',
  in_progress: 'Another replay is in progress.',
  invalid_signature: 'Unverified deliveries cannot be replayed.',
  attempt_limit: 'Attempt limit reached. Ask an admin to raise it.',
  replay_disabled: 'Replay is disabled in settings.',
  not_found: 'Delivery not found.',
};

const REPLAYABLE = new Set(['failed', 'received']);

interface Props {
  deliveryId: string;
  onClose: () => void;
  /** Called after a replay that changed state, so the timeline can refresh. */
  onReplayed?: () => void;
}

export function DeliveryDrawer({ deliveryId, onClose, onReplayed }: Props): JSX.Element {
  const api = useApi();
  const user = useUser();
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const loaded = useLoad(() => api.delivery(deliveryId), deliveryId);
  const [override, setOverride] = useState<DeliveryDetail | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [revealOpen, setRevealOpen] = useState(false);
  const [reason, setReason] = useState('');
  const delivery = override?.id === deliveryId ? override : loaded.data;

  // Move focus into the dialog, restore it on close, and keep Tab inside.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !panel.current) return;
      const focusable = panel.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input, textarea, [href], [tabindex]:not([tabindex="-1"])',
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [onClose]);

  const canReplay = atLeast(user, 'support');
  const replayable = delivery !== undefined && REPLAYABLE.has(delivery.processingStatus);

  async function replay() {
    // A ref, not state: two clicks in the same frame both see `replaying === false`.
    if (inFlight.current) return;
    inFlight.current = true;
    setReplaying(true);
    setMessage(null);
    try {
      const result = await api.replay(deliveryId);
      setMessage(REPLAY_MESSAGES[result.outcome] + (result.error ? ` ${result.error}` : ''));
      setOverride(await api.delivery(deliveryId));
      onReplayed?.();
    } catch (e) {
      setMessage(`Replay request failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      inFlight.current = false;
      setReplaying(false);
    }
  }

  async function reveal(e: SyntheticEvent) {
    e.preventDefault();
    try {
      setOverride(await api.reveal(deliveryId, reason));
      setRevealOpen(false);
      setMessage('Payload revealed. This access was recorded in the audit log.');
    } catch (err) {
      setMessage(`Reveal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        ref={panel}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <header className="drawer-header">
          <h2 id={titleId}>{delivery ? delivery.eventType : 'Delivery'}</h2>
          <button
            type="button"
            className="ghost"
            onClick={onClose}
            aria-label="Close delivery details"
          >
            ✕
          </button>
        </header>

        {loaded.error && <p role="alert">Could not load delivery: {loaded.error.message}</p>}
        {!delivery && !loaded.error && <p aria-busy="true">Loading…</p>}

        {delivery && (
          <>
            <dl className="facts">
              <dt>Status</dt>
              <dd>
                <StatusChip
                  tone={toneFor(delivery.processingStatus)}
                  label={delivery.processingStatus}
                />
              </dd>
              <dt>Signature</dt>
              <dd>
                <StatusChip
                  tone={toneFor(delivery.signatureStatus)}
                  label={delivery.signatureStatus}
                />
              </dd>
              <dt>Provider event</dt>
              <dd>
                <code>{delivery.provider}</code> <code>{delivery.providerEventId}</code>
              </dd>
              <dt>Received</dt>
              <dd>{formatTime(delivery.receivedAt)}</dd>
              <dt>Attempts</dt>
              <dd>{delivery.attempts}</dd>
              {delivery.lastError && (
                <>
                  <dt>Last error</dt>
                  <dd className="error-text">{delivery.lastError}</dd>
                </>
              )}
            </dl>

            <div className="actions">
              {canReplay && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => void replay()}
                  disabled={replaying || !replayable}
                  aria-describedby={replayable ? undefined : `${titleId}-why`}
                >
                  {replaying ? 'Replaying…' : 'Replay'}
                </button>
              )}
              {canReplay && !replayable && (
                <span id={`${titleId}-why`} className="hint">
                  Only failed or unprocessed deliveries with a valid signature can be replayed.
                </span>
              )}
              {atLeast(user, 'admin') && delivery.redactedPaths.length > 0 && !revealOpen && (
                <button
                  type="button"
                  onClick={() => {
                    setRevealOpen(true);
                  }}
                >
                  Reveal payload
                </button>
              )}
            </div>

            {revealOpen && (
              <form className="reveal-form" onSubmit={(e) => void reveal(e)}>
                <label htmlFor={`${titleId}-reason`}>
                  Reason for revealing (recorded in the audit log)
                </label>
                <input
                  id={`${titleId}-reason`}
                  value={reason}
                  minLength={3}
                  required
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                />
                <button type="submit">Reveal</button>
              </form>
            )}

            <p className="live" role="status" aria-live="polite">
              {message}
            </p>

            <section aria-label="Payload">
              <h3>
                Payload{' '}
                {delivery.redactedPaths.length > 0 && (
                  <span className="hint">({delivery.redactedPaths.length} values masked)</span>
                )}
              </h3>
              <pre className="json" tabIndex={0}>
                {JSON.stringify(delivery.payload, null, 2)}
              </pre>
              <h3>Headers</h3>
              <pre className="json" tabIndex={0}>
                {JSON.stringify(delivery.headers, null, 2)}
              </pre>
            </section>

            <section aria-label="Attempt history">
              <h3>Attempts</h3>
              <table>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Trigger</th>
                    <th scope="col">Started</th>
                    <th scope="col">Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {delivery.history.map((a) => (
                    <tr key={a.attemptNo}>
                      <td>{a.attemptNo}</td>
                      <td>
                        {a.trigger}
                        {a.actorId ? ` by ${a.actorId}` : ''}
                      </td>
                      <td>{formatTime(a.startedAt)}</td>
                      <td>
                        <StatusChip
                          tone={toneFor(a.outcome ?? 'pending')}
                          label={a.outcome ?? 'running'}
                        />
                        {a.error && <div className="error-text">{a.error}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
