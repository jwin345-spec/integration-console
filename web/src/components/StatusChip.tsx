import type { JSX } from 'react';

export type ChipTone = 'ok' | 'failed' | 'pending' | 'warn' | 'muted';

const ICON: Record<ChipTone, string> = {
  ok: '✓',
  failed: '✕',
  pending: '…',
  warn: '!',
  muted: '–',
};

/**
 * A status pill. Colour is never the only signal: every chip carries an icon
 * and a text label, so it reads the same for colour-blind users and screen
 * readers.
 */
export function StatusChip({ tone, label }: { tone: ChipTone; label: string }): JSX.Element {
  return (
    <span className={`chip chip-${tone}`} data-tone={tone}>
      <span aria-hidden="true" className="chip-icon">
        {ICON[tone]}
      </span>
      {label}
    </span>
  );
}

/** Maps any raw status the API returns to a chip tone. */
export function toneFor(status: string): ChipTone {
  switch (status) {
    case 'ok':
    case 'processed':
    case 'succeeded':
    case 'active':
    case 'healthy':
    case 'valid':
      return 'ok';
    case 'failed':
    case 'rejected':
    case 'invalid':
    case 'refresh_failed':
    case 'expired':
      return 'failed';
    case 'pending':
    case 'processing':
    case 'received':
    case 'queued':
    case 'running':
    case 'in_progress':
      return 'pending';
    case 'expiring':
    case 'duplicate':
    case 'missing':
    case 'already_processed':
      return 'warn';
    default:
      return 'muted';
  }
}
