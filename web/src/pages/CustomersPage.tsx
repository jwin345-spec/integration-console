import { type JSX, useState } from 'react';
import { useApi } from '../context';
import { useDebounced, useLoad } from '../hooks';

export function CustomersPage(): JSX.Element {
  const api = useApi();
  const [q, setQ] = useState('');
  const term = useDebounced(q.trim(), 200);
  const results = useLoad(() => api.searchCustomers(term), term);

  return (
    <section aria-labelledby="customers-title">
      <h1 id="customers-title">Customers</h1>
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
        }}
      >
        <label htmlFor="customer-search">
          Search by name, slug, customer id or provider account id
        </label>
        <input
          id="customer-search"
          type="search"
          value={q}
          autoFocus
          placeholder="e.g. Tidewell or acct_tidewell_hubspot"
          onChange={(e) => {
            setQ(e.target.value);
          }}
        />
      </form>
      {results.error && <p role="alert">Search failed: {results.error.message}</p>}
      <p className="hint" role="status" aria-live="polite">
        {results.loading ? 'Searching…' : `${results.data?.length ?? 0} customers`}
      </p>
      <ul className="card-list">
        {results.data?.map((c) => (
          <li key={c.id}>
            <a className="card" href={`#/customers/${encodeURIComponent(c.id)}`}>
              <strong>{c.name}</strong>
              <span className="hint">
                {c.slug} · {c.plan} · <code>{c.id}</code>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
