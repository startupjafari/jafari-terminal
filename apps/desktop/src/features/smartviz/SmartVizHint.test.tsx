import { act, fireEvent, render, screen } from '@testing-library/react';
import { clearMocks } from '@tauri-apps/api/mocks';
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useSessions } from '../../stores/sessions';
import { useSettings } from '../../stores/settings';
import { useLayout } from '../../stores/layout';
import { fakeCapabilities, installFakeCore } from '../../test/fakeCore';
import { useCapabilities } from '../server/capabilities';
import { forgetTabIntents, pendingIntent } from '../server/navigate';
import { ServerWorkspace } from '../server/ServerWorkspace';
import type { TerminalTab } from '../workspace/layout';
import { attachSmartViz, detachSmartViz } from './attach';
import { HINT_TTL_MS, SmartVizHint } from './SmartVizHint';
import { onCommand, useSmartViz } from './store';

const TAB: TerminalTab = {
  id: 't1',
  kind: 'terminal',
  title: null,
  color: null,
  pinned: false,
  root: { type: 'leaf', paneId: 'p' },
  activePane: 'p',
};

function renderHint() {
  return render(
    <div>
      <input aria-label="терминал" />
      <SmartVizHint tabId="t1" sessionId="s1" />
    </div>,
  );
}

const run = (line: string, cwd: string | null = null) => act(() => onCommand('s1', line, cwd));

describe('Smart Command Visualization chip', () => {
  let core: ReturnType<typeof installFakeCore>;

  beforeEach(async () => {
    core = installFakeCore();
    await useSettings.getState().load();
    useSmartViz.setState({ bySession: {} });
    useCapabilities.setState({
      bySession: { s1: { status: 'ready', caps: fakeCapabilities() } },
    });
    useLayout.setState({
      layout: {
        tabs: [TAB],
        activeTab: 't1',
        panes: { p: { id: 'p', spec: { type: 'ssh', profileId: 'p1' }, sessionId: 's1' } },
      },
    });
    forgetTabIntents('t1');
  });
  afterEach(() => {
    vi.useRealTimers();
    clearMocks();
  });

  it('offers the section without taking the focus; opening passes the typed intent', () => {
    renderHint();
    const terminal = screen.getByLabelText('терминал');
    terminal.focus();
    run('sudo docker images');
    const hint = screen.getByRole('status', { name: 'Подсказка визуализации команды' });
    expect(hint).toHaveTextContent('Открыть: Docker — образы');
    expect(document.activeElement).toBe(terminal);

    const open = screen.getByRole('button', { name: /Открыть: Docker — образы/ });
    // A press does not move the focus (the terminal keeps the keyboard).
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    open.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    fireEvent.click(open);
    expect(pendingIntent('t1')).toEqual({ section: 'docker', tab: 'images' });
    expect((useLayout.getState().layout.tabs[0] as TerminalTab).server?.section).toBe('docker');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows what exactly opens, and the next command replaces or clears it', () => {
    renderHint();
    run('ls -la', '/var/www');
    expect(screen.getByRole('status')).toHaveTextContent('Открыть: Файлы/var/www');
    run('journalctl -fu nginx');
    expect(screen.getByRole('status')).toHaveTextContent('Журнал systemdnginx.service');
    run('echo hi');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('nothing for a section this server cannot open', () => {
    useCapabilities.setState({
      bySession: {
        s1: {
          status: 'ready',
          caps: fakeCapabilities({
            docker: { installed: false, daemon: false, serverVersion: null, problem: null },
          }),
        },
      },
    });
    renderHint();
    run('docker ps');
    expect(screen.queryByRole('status')).toBeNull();
    run('free -h');
    expect(screen.getByRole('status')).toHaveTextContent('Обзор — память');
    // Capabilities not known yet: no suggestion for sections that need them.
    useCapabilities.setState({ bySession: {} });
    run('systemctl status nginx');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('«не предлагать» mutes the kind in the settings', async () => {
    renderHint();
    run('docker ps');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Не предлагать для «docker ps»' }));
    });
    expect(core.settings().smartViz.muted).toEqual(['docker.ps']);
    expect(screen.queryByRole('status')).toBeNull();
    run('docker ps -a');
    expect(screen.queryByRole('status')).toBeNull();
    run('docker images');
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('nothing at all when visualization is off; turning it off hides a shown chip', async () => {
    renderHint();
    run('free -h');
    expect(screen.getByRole('status')).toBeInTheDocument();
    await act(() => useSettings.getState().save({ smartViz: { enabled: false } }));
    expect(screen.queryByRole('status')).toBeNull();
    run('df -h');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('goes by itself unless the pointer rests on it; × hides it', () => {
    vi.useFakeTimers();
    renderHint();
    run('df -h');
    act(() => vi.advanceTimersByTime(HINT_TTL_MS - 1));
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(HINT_TTL_MS * 2));
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.mouseLeave(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(HINT_TTL_MS));
    expect(screen.queryByRole('status')).toBeNull();
    run('df -h');
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть подсказку' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a suggestion made while no chip was shown (classic mode) does not show up late', () => {
    vi.useFakeTimers();
    run('df -h');
    act(() => vi.advanceTimersByTime(HINT_TTL_MS + 1));
    renderHint();
    act(() => vi.advanceTimersByTime(0));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('end to end: a line typed in the SSH terminal brings the chip; the terminal is untouched', async () => {
    // kubectl on the server: the Kubernetes section can open.
    useCapabilities.setState({
      bySession: {
        s1: { status: 'ready', caps: fakeCapabilities({ tools: ['bash', 'kubectl'] }) },
      },
    });
    const term = new Terminal({ cols: 60, rows: 10, allowProposedApi: true });
    const sent: string[] = [];
    term.onData((d) => sent.push(d));
    attachSmartViz('s1', term);
    renderHint();
    const out = (s: string) => new Promise<void>((r) => term.write(s, r));
    await out('deploy@web-01:~$ ');
    for (const ch of 'kubectl get pods -n shop') {
      term.input(ch, true);
      await out(ch);
    }
    term.input('\r', true);
    await act(() => out('\r\nNAME   READY\r\n'));
    expect(screen.getByRole('status')).toHaveTextContent('Kubernetes');
    expect(screen.getByRole('status')).toHaveTextContent('shop · pods');
    // What went to the shell is exactly what was typed.
    expect(sent.join('')).toBe('kubectl get pods -n shop\r');
    act(() => detachSmartViz('s1'));
    expect(screen.queryByRole('status')).toBeNull();
    term.dispose();
  });

  it('sits over the SSH terminal in the visual and hybrid layouts, not in classic', () => {
    const ssh: SessionInfo = {
      id: 's1',
      kind: {
        type: 'ssh',
        profileId: 'p1',
        profileName: 'web',
        host: 'web1',
        port: 22,
        username: 'deploy',
        viaJump: false,
      },
      title: 'web',
      state: 'connected',
      exit: null,
      error: null,
      createdAt: 1,
      revision: 1,
      logging: null,
    };
    useSessions.setState({ sessions: { s1: ssh } });
    const Host = () => {
      const tab = useLayout((s) => s.layout.tabs[0] as TerminalTab);
      return (
        <TooltipProvider>
          <ServerWorkspace tab={tab}>
            <div data-testid="terminal" />
          </ServerWorkspace>
        </TooltipProvider>
      );
    };
    render(<Host />);
    run('free -h');
    const HINT = 'Подсказка визуализации команды';
    const hint = screen.getByRole('status', { name: HINT });
    expect(hint.parentElement).toBe(screen.getByTestId('terminal').parentElement);
    act(() => useLayout.getState().setServerView('t1', { mode: 'hybrid' }));
    // By name: the hybrid layout's files pane also shows a loading skeleton (role=status).
    expect(screen.getByRole('status', { name: HINT })).toBeInTheDocument();
    act(() => useLayout.getState().setServerView('t1', { mode: 'classic' }));
    expect(screen.queryByRole('status', { name: HINT })).toBeNull();
  });
});
