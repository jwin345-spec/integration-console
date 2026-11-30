import { type JSX, useEffect, useState } from 'react';
import type { User } from '../../src/shared/types';
import { atLeast, useApi, UserContext } from './context';
import { useHashRoute } from './hooks';
import { AuditPage, LoginPage, SettingsPage } from './pages/AdminPages';
import { CustomerPage } from './pages/CustomerPage';
import { CustomersPage } from './pages/CustomersPage';
import { TokenHealthPage } from './pages/TokenHealthPage';

export function App(): JSX.Element {
  const api = useApi();
  const route = useHashRoute();
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    api.me().then(setUser, () => {
      setUser(null);
    });
  }, [api]);

  if (user === undefined) return <p aria-busy="true">Loading…</p>;
  if (user === null) return <LoginPage onLogin={setUser} />;

  const [section, id] = route;
  let page: JSX.Element;
  if (section === 'customers' && id) page = <CustomerPage key={id} customerId={id} />;
  else if (section === 'token-health') page = <TokenHealthPage />;
  else if (section === 'audit' && atLeast(user, 'support')) page = <AuditPage />;
  else if (section === 'settings') page = <SettingsPage />;
  else page = <CustomersPage />;

  const nav: [string, string, boolean][] = [
    ['#/', 'Customers', section === undefined || section === 'customers'],
    ['#/token-health', 'Token health', section === 'token-health'],
    ...(atLeast(user, 'support')
      ? [['#/audit', 'Audit log', section === 'audit'] as [string, string, boolean]]
      : []),
    ['#/settings', 'Settings', section === 'settings'],
  ];

  return (
    <UserContext.Provider value={user}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <span className="brand">Integration Console</span>
        <nav aria-label="Main">
          <ul>
            {nav.map(([href, label, current]) => (
              <li key={href}>
                <a href={href} aria-current={current ? 'page' : undefined}>
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <span className="whoami">
          {user.displayName}{' '}
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void api.logout().finally(() => {
                setUser(null);
              });
            }}
          >
            Sign out
          </button>
        </span>
      </header>
      <main id="main" tabIndex={-1}>
        {page}
      </main>
    </UserContext.Provider>
  );
}
