import { type JSX, useState } from 'react';
import type { TokenHealthReport } from '../../../src/shared/types';
import { StatusChip, toneFor } from '../components/StatusChip';
import { useApi } from '../context';
import { relativeDays } from '../format';
import { useDebounced, useLoad } from '../hooks';

export function TokenHealthView({ report }: { report: TokenHealthReport }): JSX.Element {
  return (
    <>
      <h2>By provider</h2>
      <table>
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col">Total</th>
            <th scope="col">Healthy</th>
            <th scope="col">Expiring</th>
            <th scope="col">Expired</th>
            <th scope="col">Refresh failing</th>
            <th scope="col">Revoked</th>
          </tr>
        </thead>
        <tbody>
          {report.summary.map((s) => (
            <tr key={s.provider}>
              <th scope="row">{s.provider}</th>
              <td>{s.total}</td>
              <td>{s.healthy}</td>
              <td>{s.expiring}</td>
              <td>{s.expired}</td>
              <td>{s.refreshFailed}</td>
              <td>{s.revoked}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Needs attention ({report.atRisk.length})</h2>
      {report.atRisk.length === 0 ? (
        <p>Every connection is healthy for the next {report.withinDays} days.</p>
      ) : (
        <ul className="card-list">
          {report.atRisk.map((e) => (
            <li key={e.connectionId} className="card">
              <span>
                <StatusChip tone={toneFor(e.state)} label={e.state.replace('_', ' ')} />{' '}
                <a href={`#/customers/${encodeURIComponent(e.customerId)}`}>{e.customerName}</a> ·{' '}
                {e.provider}
              </span>
              <span className="hint">
                {relativeDays(e.tokenExpiresAt, Date.parse(report.generatedAt))}
              </span>
              {e.lastRefreshError && <span className="error-text">{e.lastRefreshError}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function TokenHealthPage(): JSX.Element {
  const api = useApi();
  const [days, setDays] = useState(7);
  const windowDays = useDebounced(days, 250);
  const report = useLoad(() => api.tokenHealth(windowDays), String(windowDays));

  return (
    <section aria-labelledby="health-title">
      <h1 id="health-title">Token health</h1>
      <label htmlFor="window-days">Flag tokens expiring within (days)</label>
      <input
        id="window-days"
        type="number"
        min={0}
        max={365}
        value={days}
        onChange={(e) => {
          setDays(Math.max(0, Math.min(365, Number(e.target.value) || 0)));
        }}
      />
      {report.error && <p role="alert">{report.error.message}</p>}
      {report.data ? <TokenHealthView report={report.data} /> : <p aria-busy="true">Loading…</p>}
    </section>
  );
}
