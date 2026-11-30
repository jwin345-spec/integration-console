import type {
  ApiError,
  AuditEntry,
  Customer,
  CustomerDetail,
  DeliveryDetail,
  ReplayResult,
  Settings,
  TimelinePage,
  TimelineKind,
  TimelineStatus,
  TokenHealthReport,
  Provider,
  User,
} from '../../src/shared/types';

export interface TimelineParams {
  status?: TimelineStatus | undefined;
  provider?: Provider | undefined;
  kind?: TimelineKind | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

/** Everything the UI needs from the server. Components take this interface so tests can fake it. */
export interface Api {
  me(): Promise<User | null>;
  demoUsers(): Promise<User[]>;
  login(username: string): Promise<User>;
  logout(): Promise<void>;
  searchCustomers(q: string): Promise<Customer[]>;
  customer(id: string): Promise<CustomerDetail>;
  timeline(customerId: string, params: TimelineParams): Promise<TimelinePage>;
  delivery(id: string): Promise<DeliveryDetail>;
  replay(id: string): Promise<ReplayResult>;
  reveal(id: string, reason: string): Promise<DeliveryDetail>;
  tokenHealth(withinDays?: number): Promise<TokenHealthReport>;
  settings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  audit(): Promise<AuditEntry[]>;
}

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      // The server requires this on cookie-authenticated mutations (CSRF guard).
      'x-console-csrf': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as unknown;
  // Replay answers 409 with a normal result body (already processed, in progress...).
  if (!res.ok && !(res.status === 409 && url.endsWith('/replay'))) {
    const err = data as Partial<ApiError> | null;
    throw new RequestError(res.status, err?.error ?? 'http_error', err?.message ?? res.statusText);
  }
  return data as T;
}

const qs = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== '') search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
};

export const httpApi: Api = {
  async me() {
    try {
      return await request<User>('GET', '/api/me');
    } catch (e) {
      if (e instanceof RequestError && e.status === 401) return null;
      throw e;
    }
  },
  demoUsers: () => request('GET', '/api/session/demo-users'),
  login: async (username) =>
    (await request<{ user: User }>('POST', '/api/session', { username })).user,
  logout: () => request('DELETE', '/api/session'),
  searchCustomers: (q) => request('GET', `/api/customers${qs({ q })}`),
  customer: (id) => request('GET', `/api/customers/${encodeURIComponent(id)}`),
  timeline: (customerId, p) =>
    request('GET', `/api/customers/${encodeURIComponent(customerId)}/timeline${qs({ ...p })}`),
  delivery: (id) => request('GET', `/api/deliveries/${encodeURIComponent(id)}`),
  replay: (id) => request('POST', `/api/deliveries/${encodeURIComponent(id)}/replay`),
  reveal: (id, reason) =>
    request('POST', `/api/deliveries/${encodeURIComponent(id)}/reveal`, { reason }),
  tokenHealth: (withinDays) => request('GET', `/api/token-health${qs({ withinDays })}`),
  settings: () => request('GET', '/api/settings'),
  updateSettings: (patch) => request('PATCH', '/api/settings', patch),
  audit: () => request('GET', '/api/audit?limit=200'),
};
