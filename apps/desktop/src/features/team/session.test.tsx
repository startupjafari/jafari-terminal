import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ErrorPayload, SessionInfo } from '@jafari-terminal/shared-types';

import { useSessions } from '../../stores/sessions';
import { useTeam } from '../../stores/team';
import { installFakeCore } from '../../test/fakeCore';
import { teamServer, TEAM_NOW } from '../../test/fakeTeam';
import { SessionBanner } from '../terminal/SessionBanner';
import * as L from '../workspace/layout';
import { paneTitle, specLabel } from '../workspace/titles';
import { teamEnvironmentOf } from './titles';
import { withoutTeamPanes } from './workspace';

function teamSession(error: ErrorPayload | null, state: SessionInfo['state'] = 'error') {
  const info: SessionInfo = {
    id: 's1',
    kind: {
      type: 'ssh',
      profileId: 'team:web1:deploy',
      profileName: 'web-1',
      host: 'web1.acme.test',
      port: 22,
      username: 'deploy',
      viaJump: false,
      teamServerId: 'web1',
    },
    title: 'web-1',
    state,
    exit: null,
    error,
    createdAt: 1,
    revision: 1,
    logging: null,
  };
  useSessions.setState({ sessions: { s1: info }, remoteTitles: {} });
  return info;
}

describe('sessions on team servers', () => {
  beforeEach(() => {
    installFakeCore();
    useTeam.setState({
      status: null,
      catalog: {
        servers: [teamServer({ id: 'web1', name: 'web-1', environment: 'production' })],
        syncedAt: TEAM_NOW,
        routes: [],
      },
      catalogPhase: 'ready',
      catalogError: null,
    });
  });

  it('an untrusted host is a blocking error with the reason and NO way to trust it (T9)', () => {
    render(
      <SessionBanner
        session={teamSession({
          code: 'ssh.team_host_untrusted',
          message: 'host certificate signed by an unknown authority',
          details: { reason: 'unknownAuthority', host: 'web1.acme.test', port: 22 },
        })}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      'Сервер не подтверждён удостоверяющим центром команды. Подключение заблокировано.',
    );
    expect(alert).toHaveTextContent(
      'Причина: сертификат подписан не удостоверяющим центром этого пространства.',
    );
    expect(alert).toHaveTextContent('Доверить этот сервер вручную нельзя.');
    // No dialog, no «trust», no «check the key», not even a button.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(/Довер(ять|ие)/)).not.toBeInTheDocument();
  });

  it.each([
    ['noCertificate', 'сервер предъявил ключ без сертификата'],
    ['expired', 'сертификат сервера истёк или ещё не действует'],
    ['wrongHost', 'сертификат выдан другому серверу'],
    ['somethingNew', 'сервер не прошёл проверку'],
  ])('names the reason %s', (reason, text) => {
    render(
      <SessionBanner
        session={teamSession({
          code: 'ssh.team_host_untrusted',
          message: 'x',
          details: { reason },
        })}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });

  it('a rejected certificate never asks for a password', () => {
    render(
      <SessionBanner
        session={teamSession({ code: 'ssh.auth_failed', message: 'denied', details: {} })}
      />,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Сервер не принял сертификат команды');
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ввести' })).not.toBeInTheDocument();
  });

  it('certificate expired with the Team Server unreachable: says exactly that', () => {
    render(
      <SessionBanner
        session={teamSession({ code: 'team.certificate_expired', message: 'expired' })}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Сертификат истёк, а Team Server недоступен — получить новый сейчас нельзя.',
    );
  });

  it('tabs and panes are titled with the server and the OS user', () => {
    const info = teamSession(null, 'connected');
    const pane: L.Pane = {
      id: 'p1',
      spec: { type: 'ssh', profileId: 'team:web1:deploy' },
      sessionId: info.id,
    };
    expect(paneTitle(pane)).toBe('web-1 · deploy');
    // Before the session exists, and for a server that left the catalog.
    expect(specLabel(pane.spec)).toBe('web-1 · deploy');
    expect(specLabel({ type: 'ssh', profileId: 'team:gone:root' })).toBe('Сервер команды · root');
    // The shell's own title wins, as for any session.
    useSessions.setState({ remoteTitles: { s1: 'deploy@web1: ~' } });
    expect(paneTitle(pane)).toBe('deploy@web1: ~');
  });

  it('takes the environment badge from the catalog', () => {
    expect(teamEnvironmentOf('team:web1:deploy')).toBe('production');
    expect(teamEnvironmentOf('team:gone:deploy')).toBeUndefined();
    expect(teamEnvironmentOf('p1')).toBeUndefined();
  });

  it('team panes are left out of saved layouts; personal and local ones stay', () => {
    let state = L.EMPTY;
    const add = (id: string, profileId: string | null) => {
      state = L.addTab(state, {
        id,
        spec: profileId ? { type: 'ssh', profileId } : { type: 'local', shellId: null },
        sessionId: null,
      });
    };
    add('local', null);
    add('own', 'p1');
    add('team', 'team:web1:deploy');
    state = L.addSftpTab(state, { profileId: 'team:web1:deploy', sessionId: null }, { id: 'sftp' });
    const saved = L.toWorkspaceLayout(withoutTeamPanes(state));
    expect(JSON.stringify(saved)).not.toContain('team:');
    expect(saved.tabs).toHaveLength(2);
    // The live layout is untouched.
    expect(state.tabs).toHaveLength(4);
  });
});
