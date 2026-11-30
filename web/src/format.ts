const dateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export const formatTime = (iso: string | null): string =>
  iso ? dateTime.format(new Date(iso)) : '—';

export function relativeDays(iso: string | null, now = Date.now()): string {
  if (!iso) return 'no expiry';
  const days = (new Date(iso).getTime() - now) / 86_400_000;
  if (days < 0) return `expired ${Math.ceil(-days)}d ago`;
  if (days < 1) return `expires in ${Math.max(1, Math.round(days * 24))}h`;
  return `expires in ${Math.floor(days)}d`;
}
