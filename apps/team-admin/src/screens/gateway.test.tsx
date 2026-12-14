import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { AuditKind } from '../components/audit-bits';
import { AuditGatewayLinks } from '../components/gateway-bits';
import { ServerGatewayDialog } from '../components/server-gateway';
import { renderScreen, renderWithApp, testApi } from '../test/render';
import { GatewaysScreen } from './gateways';
import { RecordingsScreen } from './recordings';
import { SessionsScreen } from './sessions';

const HOST_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1wZ2l0aHViLWJyZWFrLWdsYXNzLXRlc3Qta2V5MDE root@qa-1';

function serverOf(api: ReturnType<typeof testApi>, id: string) {
  return api.data.servers.find((s) => s.id === id)!;
}

describe('server access mode editor', () => {
  it('warns that «both» leaves an unrecorded direct path, and saves the mode', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<ServerGatewayDialog server={serverOf(api, 's-dev-1')} onClose={() => {}} />, api);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Record sessions');
    await user.click(within(dialog).getByRole('combobox', { name: 'Access mode' }));
    await user.click(await screen.findByRole('option', { name: 'Direct and gateway' }));
    expect(within(dialog).getByText(/The direct path stays open/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('switch', { name: 'Record sessions' }));
    expect(within(dialog).getByText(/sessions around the gateway are NOT recorded/)).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.data.gateway.servers['s-dev-1']).toEqual({
        access: 'both',
        recordSessions: true,
        allowSftp: false,
      }),
    );
  });

  it('shows a host certificate once, with the sshd lines and the gw- principal files', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<ServerGatewayDialog server={serverOf(api, 's-qa-1')} onClose={() => {}} />, api);
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Host public key'), HOST_KEY);
    await user.click(within(dialog).getByRole('button', { name: 'Sign host certificate' }));

    expect(await within(dialog).findByText(/is shown once/)).toBeInTheDocument();
    expect(within(dialog).getByText(/^ssh-ed25519-cert-v01@openssh.com /)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/AuthorizedPrincipalsFile \/etc\/ssh\/jafari-team\/principals\/%u/),
    ).toBeInTheDocument();
    expect(within(dialog).getAllByText(/'gw-[0-9a-f]{16}-qa'/).length).toBeGreaterThan(0);
    // Once: the form to sign is gone; nothing re-fetches the certificate.
    expect(within(dialog).queryByLabelText('Host public key')).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: 'Sign host certificate' }),
    ).not.toBeInTheDocument();
  });

  it('shows the server’s reason when the server has an agent', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(
      <ServerGatewayDialog server={serverOf(api, 's-billing-1')} onClose={() => {}} />,
      api,
    );
    const dialog = await screen.findByRole('dialog');
    await user.type(await within(dialog).findByLabelText('Host public key'), HOST_KEY);
    await user.click(within(dialog).getByRole('button', { name: 'Sign host certificate' }));
    expect(
      await within(dialog).findByText(/this server has an agent: it registers its host key/),
    ).toBeInTheDocument();
  });
});

describe('gateways screen', () => {
  it('shows the enrolment command once and only to an admin', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<GatewaysScreen />, api);
    const table = await screen.findByRole('table', { name: 'SSH gateways' });
    const row = within(table).getByText('gw-ast-1').closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Enrol' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Generate token' }));
    const command = await within(dialog).findByLabelText('Install command');
    expect(command.textContent).toMatch(
      /jafari-team-gateway enroll --server .* --token-file \/dev\/stdin/,
    );
    expect(command.textContent).toMatch(/\njtw_\w+\nJAFARI_TEAM_GATEWAY_TOKEN$/);
    expect(
      within(dialog).queryByRole('button', { name: 'Generate token' }),
    ).not.toBeInTheDocument();
  });

  it('lets the auditor read gateways and settings without any action', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<GatewaysScreen />, api);
    const table = await screen.findByRole('table', { name: 'SSH gateways' });
    expect(within(table).getByText('gw-ala-1')).toBeInTheDocument();
    expect(within(table).getAllByText('Not enrolled').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Add gateway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Enrol/ })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Recording and limits' }));
    const dialog = await screen.findByRole('dialog', { name: 'Recording and session limits' });
    expect(await within(dialog).findByRole('switch', { name: 'Record keystrokes' })).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('asks the owner to confirm keystroke recording before saving it', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-olga' });
    renderScreen(<GatewaysScreen />, api);
    await user.click(await screen.findByRole('button', { name: 'Recording and limits' }));
    const dialog = await screen.findByRole('dialog', { name: 'Recording and session limits' });
    await user.click(await within(dialog).findByRole('switch', { name: 'Record keystrokes' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Yes, record keystrokes' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.data.gateway.settings.recordInput).toBe(true));
  });

  it('keeps the settings read-only for an admin', async () => {
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<GatewaysScreen />, api);
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Recording and limits' }));
    expect(await screen.findByRole('switch', { name: 'Record keystrokes' })).toBeDisabled();
    expect(screen.getByLabelText('Keep recordings, days')).toBeDisabled();
  });
});

describe('session terminate', () => {
  it('is not offered to the auditor', async () => {
    window.history.replaceState(null, '', '/sessions?id=gs-live-ops');
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<SessionsScreen />, api);
    expect(await screen.findByText('Gateway session')).toBeInTheDocument();
    await screen.findByText('198.51.100.14');
    expect(screen.queryByRole('button', { name: 'Terminate session' })).not.toBeInTheDocument();
  });

  it('asks an admin for a reason, then shows the pending termination', async () => {
    window.history.replaceState(null, '', '/sessions?id=gs-live-ops');
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-timur' });
    renderScreen(<SessionsScreen />, api);
    await user.click(await screen.findByRole('button', { name: 'Terminate session' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Terminate' }));
    expect(within(dialog).getByText('Give a reason')).toBeInTheDocument();
    expect(api.data.gateway.sessions.find((s) => s.id === 'gs-live-ops')!.terminateRequested).toBe(
      false,
    );
    await user.type(within(dialog).getByLabelText('Reason'), 'Offboarding');
    await user.click(within(dialog).getByRole('button', { name: 'Terminate' }));
    expect(await screen.findByText(/Termination requested/)).toBeInTheDocument();
    expect(api.data.gateway.sessions.find((s) => s.id === 'gs-live-ops')!.terminateRequested).toBe(
      true,
    );
  });

  it('lists the requests the gateway refused inside the session', async () => {
    window.history.replaceState(null, '', '/sessions?id=gs-live-web');
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<SessionsScreen />, api);
    const events = await screen.findByRole('table', { name: 'Audit records of the session' });
    expect(within(events).getByText('Port forwarding')).toBeInTheDocument();
    expect(within(events).getByText('db-1.prod.acme.example:5432')).toBeInTheDocument();
    expect(within(events).getByText('SSH agent')).toBeInTheDocument();
  });

  it('highlights live sessions in the list', async () => {
    const api = testApi({ signedInAs: 'm-aigerim' });
    renderScreen(<SessionsScreen />, api);
    const table = await screen.findByRole('table', { name: 'Gateway sessions' });
    expect(within(table).getAllByText('Live')).toHaveLength(3);
    expect(screen.getByText('Running now: 3')).toBeInTheDocument();
  });

  it('pages the recordings on the server and sorts by the start', async () => {
    const user = userEvent.setup();
    const api = testApi({ signedInAs: 'm-aigerim' });
    const page = vi.spyOn(api, 'pageRecordings');
    renderScreen(<RecordingsScreen />, api);
    const table = await screen.findByRole('table', { name: 'Session recordings' });
    expect(page.mock.lastCall?.[0]).toMatchObject({ page: 1, limit: 25 });
    const recorded = api.data.gateway.sessions.filter((s) => s.recorded);
    expect(within(table).getAllByRole('row')).toHaveLength(Math.min(recorded.length, 25) + 1);

    await user.click(within(table).getByRole('button', { name: /Started/ }));
    await waitFor(() =>
      expect(page.mock.lastCall?.[0]).toMatchObject({ sort: 'started', dir: 'asc' }),
    );
    const oldest = [...recorded].sort((a, b) => a.startedAt - b.startedAt)[0]!;
    await waitFor(() =>
      expect(within(table).getAllByRole('row')[1]).toHaveTextContent(oldest.memberLogin),
    );
  });
});

describe('audit records of phase 3', () => {
  it('names the kinds and links to the session and its recording', () => {
    renderWithApp(
      <>
        <AuditKind record={{ kind: 'gateway.session.denied_request', details: {} }} />
        <AuditGatewayLinks
          record={{
            kind: 'recording.download',
            details: { sessionId: 'gs-qa-closed', recordingSha256: 'ab' },
          }}
        />
      </>,
    );
    expect(screen.getByText('Gateway refused a request in a session')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Session' })).toHaveAttribute(
      'href',
      '/sessions?id=gs-qa-closed',
    );
    expect(screen.getByRole('link', { name: 'Recording' })).toHaveAttribute(
      'href',
      '/recordings?id=gs-qa-closed',
    );
  });
});

describe('recording player', () => {
  it('says the opening is audited and downloads nothing before the click', async () => {
    window.history.replaceState(null, '', '/recordings?id=gs-ops-input');
    const api = testApi({ signedInAs: 'm-aigerim' });
    const downloads = () => api.data.audit.filter((r) => r.kind === 'recording.download').length;
    const before = downloads();
    renderScreen(<RecordingsScreen />, api);
    expect(await screen.findByText('Opening the recording is audited')).toBeInTheDocument();
    expect(screen.getByText(/This recording has keystrokes/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Load and play/ })).toBeInTheDocument();
    expect(downloads()).toBe(before);
  });
});
