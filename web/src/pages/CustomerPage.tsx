import { type JSX, useCallback, useEffect, useMemo, useState } from 'react';
import {
  PROVIDERS,
  TIMELINE_KINDS,
  TIMELINE_STATUSES,
  type Provider,
  type TimelineItem,
  type TimelineKind,
  type TimelineStatus,
} from '../../../src/shared/types';
import type { TimelineParams } from '../api';
import { DeliveryDrawer } from '../components/DeliveryDrawer';
import { StatusChip, toneFor } from '../components/StatusChip';
import { useApi } from '../context';
import { formatTime, relativeDays } from '../format';
import { useLoad } from '../hooks';

const KIND_LABEL: Record<TimelineKind, string> = {
  delivery: 'Webhook',
  api_call: 'API call',
  sync_job: 'Sync job',
};

interface Feed {
  key: string;
  items: TimelineItem[];
  cursor: string | null;
  error: string | null;
}

/** `datetime-local` gives local time without a zone; the API wants ISO with offset. */
const toIso = (local: string) => (local ? new Date(local).toISOString() : undefined);

export function CustomerPage({ customerId }: { customerId: string }): JSX.Element {
  const api = useApi();
  const customer = useLoad(() => api.customer(customerId), customerId);
  const [status, setStatus] = useState<TimelineStatus | ''>('');
  const [provider, setProvider] = useState<Provider | ''>('');
  const [kind, setKind] = useState<TimelineKind | ''>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [feed, setFeed] = useState<Feed>({ key: '', items: [], cursor: null, error: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const params = useMemo<TimelineParams>(
    () => ({
      status: status || undefined,
      provider: provider || undefined,
      kind: kind || undefined,
      from: toIso(from),
      to: toIso(to),
      limit: 25,
    }),
    [status, provider, kind, from, to],
  );
  const filterKey = JSON.stringify([customerId, params, version]);

  // Reload page one whenever the filters change (or after a replay).
  useEffect(() => {
    let live = true;
    api.timeline(customerId, params).then(
      (page) => {
        if (live)
          setFeed({ key: filterKey, items: page.items, cursor: page.nextCursor, error: null });
      },
      (e: unknown) => {
        if (live) {
          setFeed({
            key: filterKey,
            items: [],
            cursor: null,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [api, customerId, params, filterKey]);

  const { items, cursor, error } = feed;
  const loading = feed.key !== filterKey || loadingMore;

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await api.timeline(customerId, { ...params, cursor });
      setFeed((f) => ({ ...f, items: [...f.items, ...page.items], cursor: page.nextCursor }));
    } catch (e) {
      setFeed((f) => ({ ...f, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setLoadingMore(false);
    }
  }

  const close = useCallback(() => {
    setOpen(null);
  }, []);
  const refresh = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  return (
    <section aria-labelledby="customer-title">
      <p>
        <a href="#/">← All customers</a>
      </p>
      <h1 id="customer-title">{customer.data?.name ?? customerId}</h1>
      {customer.error && <p role="alert">{customer.error.message}</p>}

      {customer.data && (
        <ul className="connections" aria-label="Connections">
          {customer.data.connections.map((c) => (
            <li key={c.id} className="connection">
              <strong>{c.provider}</strong>
              <StatusChip tone={toneFor(c.status)} label={c.status} />
              <span className="hint">{relativeDays(c.tokenExpiresAt)}</span>
              <code className="hint">{c.externalAccountId}</code>
              {c.lastRefreshError && <span className="error-text">{c.lastRefreshError}</span>}
            </li>
          ))}
        </ul>
      )}

      <h2>Timeline</h2>
      <form
        className="filters"
        aria-label="Timeline filters"
        onSubmit={(e) => {
          e.preventDefault();
        }}
      >
        <label>
          Status
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as TimelineStatus | '');
            }}
          >
            <option value="">Any</option>
            {TIMELINE_STATUSES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Provider
          <select
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value as Provider | '');
            }}
          >
            <option value="">Any</option>
            {PROVIDERS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label>
          Type
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as TimelineKind | '');
            }}
          >
            <option value="">Any</option>
            {TIMELINE_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          From
          <input
            type="datetime-local"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
            }}
          />
        </label>
        <label>
          To
          <input
            type="datetime-local"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
            }}
          />
        </label>
      </form>

      {error && <p role="alert">Could not load the timeline: {error}</p>}
      <ol className="timeline" aria-busy={loading}>
        {items.map((item) => (
          <li key={`${item.kind}:${item.id}`} className="timeline-item">
            <time dateTime={item.occurredAt}>{formatTime(item.occurredAt)}</time>
            <StatusChip tone={toneFor(item.status)} label={item.rawStatus} />
            <span className="kind">{KIND_LABEL[item.kind]}</span>
            <span className="provider">{item.provider}</span>
            {item.kind === 'delivery' ? (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setOpen(item.id);
                }}
              >
                {item.title}
              </button>
            ) : (
              <span className="title">{item.title}</span>
            )}
            {item.detail && (
              <span className={item.status === 'failed' ? 'detail error-text' : 'detail hint'}>
                {item.detail}
              </span>
            )}
          </li>
        ))}
      </ol>
      {!loading && items.length === 0 && !error && <p>No events match these filters.</p>}
      {cursor && (
        <button type="button" onClick={() => void loadMore()} disabled={loading}>
          {loading ? 'Loading…' : 'Load older events'}
        </button>
      )}

      {open && <DeliveryDrawer deliveryId={open} onClose={close} onReplayed={refresh} />}
    </section>
  );
}
