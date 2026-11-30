import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DeliveryDetail, ReplayResult, TokenHealthReport, User } from '../../src/shared/types';
import type { Api } from '../src/api';
import { DeliveryDrawer } from '../src/components/DeliveryDrawer';
import { StatusChip, toneFor } from '../src/components/StatusChip';
import { ApiContext, UserContext } from '../src/context';
import { TokenHealthView } from '../src/pages/TokenHealthPage';

const users: Record<User['role'], User> = {
  viewer: { id: 'usr_v', username: 'vera', displayName: 'Vera', role: 'viewer' },
  support: { id: 'usr_s', username: 'sam', displayName: 'Sam', role: 'support' },
  admin: { id: 'usr_a', username: 'ada', displayName: 'Ada', role: 'admin' },
};

const failedDelivery: DeliveryDetail = {
  id: 'dlv_1',
  customerId: 'cus_1',
  provider: 'hubspot',
  providerEventId: 'evt_42',
  eventType: 'contact.propertyChange',
  signatureStatus: 'valid',
  processingStatus: 'failed',
  attempts: 1,
  lastError: 'Timed out after 10000ms',
  receivedAt: '2026-11-20T10:00:00.000Z',
  processedAt: null,
  headers: { authorization: '[REDACTED]' },
  payload: { data: { object: { email: 'm***@tidewell.example' } } },
  redactedPaths: ['$headers.authorization', '$payload.data.object.email'],
  history: [
    {
      attemptNo: 1,
      trigger: 'webhook',
      actorId: null,
      startedAt: '2026-11-20T10:00:00.000Z',
      finishedAt: '2026-11-20T10:00:01.000Z',
      outcome: 'failed',
      error: 'Timed out after 10000ms',
    },
  ],
};

function fakeApi(overrides: Partial<Api> = {}): Api {
  const notUsed = () => Promise.reject(new Error('not used in this test'));
  return {
    me: notUsed,
    demoUsers: notUsed,
    login: notUsed,
    logout: notUsed,
    searchCustomers: notUsed,
    customer: notUsed,
    timeline: notUsed,
    delivery: vi.fn(() => Promise.resolve(failedDelivery)),
    replay: notUsed,
    reveal: notUsed,
    tokenHealth: notUsed,
    settings: notUsed,
    updateSettings: notUsed,
    audit: notUsed,
    ...overrides,
  };
}

function renderWith(ui: ReactNode, api: Api, user: User) {
  return render(
    <ApiContext.Provider value={api}>
      <UserContext.Provider value={user}>{ui}</UserContext.Provider>
    </ApiContext.Provider>,
  );
}

describe('StatusChip', () => {
  it('pairs colour with an icon and a text label', () => {
    render(<StatusChip tone={toneFor('refresh_failed')} label="refresh failed" />);
    const chip = screen.getByText('refresh failed');
    expect(chip).toHaveAttribute('data-tone', 'failed');
    expect(chip.querySelector('[aria-hidden="true"]')).toHaveTextContent('✕');
  });

  it('maps unknown statuses to a neutral tone', () => {
    expect(toneFor('something-new')).toBe('muted');
    expect(toneFor('duplicate')).toBe('warn');
  });
});

describe('DeliveryDrawer', () => {
  it('shows the redacted payload in an accessible dialog', async () => {
    renderWith(<DeliveryDrawer deliveryId="dlv_1" onClose={vi.fn()} />, fakeApi(), users.viewer);
    const dialog = await screen.findByRole('dialog', { name: 'contact.propertyChange' });
    expect(within(dialog).getByText(/m\*\*\*@tidewell\.example/)).toBeInTheDocument();
    expect(within(dialog).getByText('(2 values masked)')).toBeInTheDocument();
    // Viewers cannot replay or reveal.
    expect(within(dialog).queryByRole('button', { name: 'Replay' })).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: 'Reveal payload' }),
    ).not.toBeInTheDocument();
  });

  it('sends a single replay request even when double-clicked', async () => {
    let resolveReplay: (r: ReplayResult) => void = () => undefined;
    const replay = vi.fn(
      () =>
        new Promise<ReplayResult>((resolve) => {
          resolveReplay = resolve;
        }),
    );
    const onReplayed = vi.fn();
    const api = fakeApi({ replay });
    renderWith(
      <DeliveryDrawer deliveryId="dlv_1" onClose={vi.fn()} onReplayed={onReplayed} />,
      api,
      users.support,
    );
    const button = await screen.findByRole('button', { name: 'Replay' });

    await userEvent.dblClick(button);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Replaying…' })).toBeDisabled();

    resolveReplay({ outcome: 'processed', attemptNo: 2, error: null });
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Replayed and processed.');
    });
    expect(onReplayed).toHaveBeenCalledTimes(1);
  });

  it('disables replay for deliveries that are not replayable and says why', async () => {
    const api = fakeApi({
      delivery: () => Promise.resolve({ ...failedDelivery, processingStatus: 'processed' }),
    });
    renderWith(<DeliveryDrawer deliveryId="dlv_1" onClose={vi.fn()} />, api, users.support);
    const button = await screen.findByRole('button', { name: 'Replay' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Only failed or unprocessed deliveries/);
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    renderWith(<DeliveryDrawer deliveryId="dlv_1" onClose={onClose} />, fakeApi(), users.viewer);
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lets an admin reveal the payload after giving a reason', async () => {
    const reveal = vi.fn(() =>
      Promise.resolve({
        ...failedDelivery,
        payload: { data: { object: { email: 'maria@tidewell.example' } } },
        redactedPaths: [],
      }),
    );
    renderWith(
      <DeliveryDrawer deliveryId="dlv_1" onClose={vi.fn()} />,
      fakeApi({ reveal }),
      users.admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Reveal payload' }));
    await userEvent.type(screen.getByLabelText(/Reason for revealing/), 'Ticket 4411');
    await userEvent.click(screen.getByRole('button', { name: 'Reveal' }));

    expect(reveal).toHaveBeenCalledWith('dlv_1', 'Ticket 4411');
    expect(await screen.findByText(/maria@tidewell\.example/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('recorded in the audit log');
  });
});

describe('TokenHealthView', () => {
  it('renders the per-provider summary and the at-risk list', () => {
    const report: TokenHealthReport = {
      withinDays: 7,
      generatedAt: '2026-11-20T12:00:00.000Z',
      summary: [
        {
          provider: 'hubspot',
          total: 3,
          healthy: 1,
          expiring: 1,
          expired: 0,
          refreshFailed: 1,
          revoked: 0,
        },
      ],
      atRisk: [
        {
          connectionId: 'con_1',
          customerId: 'cus_tidewell',
          customerName: 'Tidewell Logistics',
          provider: 'hubspot',
          state: 'refresh_failed',
          tokenExpiresAt: '2026-11-19T12:00:00.000Z',
          lastRefreshError: 'invalid_grant',
        },
      ],
    };
    render(<TokenHealthView report={report} />);
    const row = screen.getByRole('row', { name: /hubspot/ });
    expect(
      within(row)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['3', '1', '1', '0', '1', '0']);
    expect(screen.getByRole('link', { name: 'Tidewell Logistics' })).toHaveAttribute(
      'href',
      '#/customers/cus_tidewell',
    );
    expect(screen.getByText('expired 1d ago')).toBeInTheDocument();
    expect(screen.getByText('invalid_grant')).toBeInTheDocument();
  });
});
