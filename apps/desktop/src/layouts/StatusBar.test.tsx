import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import type { SessionInfo, TransferInfo, TunnelStatus } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Sample } from '../features/metrics/parse';
import { useMetrics } from '../features/metrics/store';
import { addSftpTab, addTab, EMPTY, type LayoutState } from '../features/workspace/layout';
import { useBroadcast } from '../stores/broadcast';
import { useFiles } from '../stores/files';
import { useLayout } from '../stores/layout';
import { useSessions } from '../stores/sessions';
import { useTunnels } from '../stores/tunnels';
import { useUi } from '../stores/ui';
import { useSettings } from '../stores/settings';
import { defaultSettings } from '../test/fakeCore';
import { activeTabSession, sessionLabel, StatusBar, transfersSummary } from './StatusBar';
import { useStatusBar } from './statusBarStore';

function ssh(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    kind: {
      type: 'ssh',
      profileId: 'p1',
      profileName: 'prod',
      host: 'web.example',
      port: 22,
      username: 'deploy',
      viaJump: false,
    },
    title: 'prod',
    state: 'connected',
    exit: null,
    error: null,
    createdAt: 0,
    revision: 1,
    logging: null,
    ...over,
  };
}

function transfer(id: string, over: Partial<TransferInfo> = {}): TransferInfo {
  return {
    id,
    browserId: 'b1',
    direction: 'upload',
    localPath: `/tmp/${id}`,
    remotePath: `/srv/${id}`,
    size: 100,
    transferred: 50,
    state: 'running',
    policy: 'ask',
    error: null,
    errorCode: null,
    bytesPerSec: 0,
    attempts: 1,
    ...over,
  } as TransferInfo;
}

const running = (id: string): TunnelStatus =>
  ({ id, state: 'running', listening: '127.0.0.1:1', error: null, revision: 1 }) as TunnelStatus;

/** A layout with one terminal tab whose pane shows `sessionId`. */
function withSession(sessionId: string | null): LayoutState {
  return addTab(EMPTY, { id: 'pane1', spec: { type: 'local', shellId: null }, sessionId });
}

/** The active tab shows a connected SSH session: the bar is there. */
function connect(over: Partial<SessionInfo> = {}) {
  useSessions.setState({ sessions: { s1: ssh('s1', over) } });
  useLayout.setState({ layout: withSession('s1') });
}

describe('status bar', () => {
  beforeEach(() => {
    // Tunnels are already known: the bar does not ask the core.
    mockIPC(() => []);
    useStatusBar.setState({ visible: true });
    useLayout.setState({ layout: EMPTY });
    useSessions.setState({ sessions: {} });
    useMetrics.setState({ bySession: {} });
    useTunnels.setState({ tunnels: [{ id: 't0' } as never], statuses: {} });
    useFiles.setState({ transfers: {}, views: {}, transfersOpen: false });
    useBroadcast.setState({ ids: [], picking: false });
    useUi.setState({ view: 'terminals' });
  });
  afterEach(() => useStatusBar.setState({ visible: true }));

  it('is not rendered while hidden', () => {
    connect();
    useStatusBar.setState({ visible: false });
    render(<StatusBar />);
    expect(screen.queryByRole('contentinfo')).toBeNull();
    act(() => useStatusBar.getState().toggle());
    expect(screen.getByRole('contentinfo', { name: 'Строка состояния' })).toBeInTheDocument();
  });

  it('only while the active tab holds a server connection; it names it with its state', () => {
    render(<StatusBar />);
    // No tab, a local shell, a connection still being made, another view: no bar at all.
    expect(screen.queryByRole('contentinfo')).toBeNull();
    act(() =>
      useSessions.setState({
        sessions: {
          s1: ssh('s1', {
            kind: { type: 'local', shellId: 'zsh', shellName: 'Zsh' },
          }),
        },
      }),
    );
    act(() => useLayout.setState({ layout: withSession('s1') }));
    expect(screen.queryByRole('contentinfo')).toBeNull();
    act(() => connect({ state: 'connecting' }));
    expect(screen.queryByRole('contentinfo')).toBeNull();
    act(() => connect({ state: 'reconnecting' }));
    const bar = screen.getByRole('contentinfo', { name: 'Строка состояния' });
    expect(bar).toHaveTextContent('deploy@web.example');
    expect(bar).toHaveTextContent('переподключение…');
    expect(bar).not.toHaveTextContent('REC');
    act(() => useSessions.setState({ sessions: { s1: ssh('s1', { logging: 'prod-2026.log' }) } }));
    expect(bar).toHaveTextContent('REC');
    expect(bar).toHaveTextContent('Запись журнала: prod-2026.log');
    act(() => useUi.setState({ view: 'servers' }));
    expect(screen.queryByRole('contentinfo')).toBeNull();
    act(() => useUi.setState({ view: 'terminals' }));
    act(() => connect({ state: 'disconnected' }));
    expect(screen.queryByRole('contentinfo')).toBeNull();
  });

  it('counts running tunnels and opens them', () => {
    useTunnels.setState({
      statuses: { a: running('a'), b: running('b'), c: { ...running('c'), state: 'stopped' } },
    });
    connect();
    render(<StatusBar />);
    fireEvent.click(screen.getByRole('button', { name: /Туннели: 2/ }));
    expect(useUi.getState().view).toBe('tunnels');
  });

  it('sums transfers in progress and brings their SFTP tab forward', () => {
    // The terminal tab in front is connected to s2; the transfers ride on s1's SFTP tab.
    let layout = withSession('s2');
    layout = addSftpTab(layout, { profileId: 'p1', sessionId: 's1' }, { id: 'sftp1' });
    layout = { ...layout, activeTab: layout.tabs[0]!.id };
    useLayout.setState({ layout });
    useSessions.setState({ sessions: { s1: ssh('s1'), s2: ssh('s2') } });
    useFiles.setState({
      transfers: {
        x: transfer('x', { size: 100, transferred: 80 }),
        y: transfer('y', { size: 300, transferred: 150, state: 'queued' }),
        z: transfer('z', { state: 'done' }),
      },
      views: { sftp1: { browser: { id: 'b1' } } as never },
    });
    render(<StatusBar />);
    const button = screen.getByRole('button', { name: /Передачи: 2/ });
    // (80 + 150) of (100 + 300) bytes.
    expect(button.textContent).toBe('Передачи: 2 · 57%');
    fireEvent.click(button);
    // The SFTP tab carrying them comes forward with its queue unfolded.
    expect(useLayout.getState().layout.activeTab).toBe('sftp1');
    expect(useFiles.getState().transfersOpen).toBe(true);
  });

  it('shows Broadcast while it is on; a click opens the session picker', () => {
    useBroadcast.setState({ ids: ['s1', 's2'] });
    connect();
    render(<StatusBar />);
    fireEvent.click(screen.getByRole('button', { name: /BROADCAST/ }));
    expect(useBroadcast.getState().picking).toBe(true);
  });

  it('shows the connected SSH tab’s chips; numbers going past STALE_MS are dimmed with their age', () => {
    const metricsAt = (at: number) => {
      const sample: Sample = {
        at,
        cpu: 69.6,
        mem: 91,
        memUsed: 1,
        memTotal: 2,
        disk: 10,
        diskUsed: 1,
        diskSize: 10,
        load1: 1,
        load5: 1,
        load15: 1,
        rx: 0,
        tx: 0,
        uptime: 60,
      };
      useMetrics.setState({
        bySession: {
          s1: {
            samples: [sample],
            raw: null,
            info: null,
            rttMs: 20,
            failed: false,
            checkedAt: at,
            top: null,
          },
        },
      });
    };
    useSessions.setState({ sessions: { s1: ssh('s1') } });
    useLayout.setState({ layout: withSession('s1') });
    metricsAt(Date.now());
    const { unmount } = render(<StatusBar />);
    const chips = screen.getByRole('group', { name: 'Показатели сервера' });
    // The same rounding and levels as everywhere: 69.6 reads «70%», amber; 91 — red.
    expect(within(chips).getByRole('button', { name: /^CPU: 70%/ })).toHaveAttribute(
      'data-level',
      'warn',
    );
    expect(within(chips).getByRole('button', { name: /^RAM: 91%/ })).toHaveAttribute(
      'data-level',
      'crit',
    );
    unmount();

    // Already old when the tab comes forward (ТЗ §9): not shown — «—» until
    // this server's next sample.
    metricsAt(Date.now() - 60_000);
    const second = render(<StatusBar />);
    const blank = screen.getByRole('group', { name: 'Показатели сервера' });
    expect(blank).not.toHaveAttribute('data-stale');
    expect(within(blank).getByRole('button', { name: /^CPU: —/ })).toBeTruthy();
    second.unmount();

    // Shown live, then the probe stops answering: they stay, dimmed, with their age.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      metricsAt(Date.now());
      render(<StatusBar />);
      act(() => vi.advanceTimersByTime(60_000));
      const old = screen.getByRole('group', { name: 'Показатели сервера, данные 1 мин назад' });
      expect(old).toHaveAttribute('data-stale', 'true');
      expect(
        within(old).getByRole('button', { name: /^CPU: 70% · данные 1 мин назад/ }),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('colours the chips by the thresholds of Настройки → Мониторинг', () => {
    const sample: Sample = {
      at: Date.now(),
      cpu: 55,
      mem: 40,
      memUsed: 1,
      memTotal: 2,
      disk: 10,
      diskUsed: 1,
      diskSize: 10,
      load1: 1,
      load5: 1,
      load15: 1,
      rx: 0,
      tx: 0,
      uptime: 60,
    };
    useMetrics.setState({
      bySession: {
        s1: {
          samples: [sample],
          raw: null,
          info: null,
          rttMs: 20,
          failed: false,
          checkedAt: sample.at,
          top: null,
        },
      },
    });
    useSessions.setState({ sessions: { s1: ssh('s1') } });
    useLayout.setState({ layout: withSession('s1') });
    useSettings.setState({
      settings: {
        ...defaultSettings(),
        monitoring: { intervals: {}, thresholds: { cpu: { warn: 40, crit: 50 } } },
      },
    });
    render(<StatusBar />);
    const chips = screen.getByRole('group', { name: 'Показатели сервера' });
    // 55% is calm at 70 / 90, red at 40 / 50; RAM keeps the defaults.
    expect(within(chips).getByRole('button', { name: /^CPU: 55%/ })).toHaveAttribute(
      'data-level',
      'crit',
    );
    expect(within(chips).getByRole('button', { name: /^RAM: 40%/ })).toHaveAttribute(
      'data-level',
      'ok',
    );
    act(() => useSettings.setState({ settings: defaultSettings() }));
    expect(within(chips).getByRole('button', { name: /^CPU: 55%/ })).toHaveAttribute(
      'data-level',
      'ok',
    );
  });

  it('the connection at the left end, «Подробнее» at the right; no Настройки (the sidebar has it)', () => {
    connect();
    render(<StatusBar />);
    const bar = screen.getByRole('contentinfo', { name: 'Строка состояния' });
    expect(within(bar).queryByRole('button', { name: 'Настройки' })).toBeNull();
    const more = within(bar).getByRole('button', { name: 'Подробнее' });
    expect(bar.lastElementChild!.contains(more)).toBe(true);
    fireEvent.click(more);
    expect(screen.getByRole('dialog', { name: 'Строка состояния: подробности' })).toHaveTextContent(
      'Пороги нагрузки…',
    );
  });

  it('the session clock ticks only while it can be seen', () => {
    const observers: { cb: IntersectionObserverCallback; el: Element | null }[] = [];
    class FakeObserver {
      constructor(cb: IntersectionObserverCallback) {
        observers.push({ cb, el: null });
      }
      observe(el: Element) {
        observers[observers.length - 1]!.el = el;
      }
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      vi.setSystemTime(42_000);
      connect({ createdAt: 0 });
      render(<StatusBar />);
      const clockOf = () => observers.find((o) => o.el?.textContent?.match(/^\d\d:\d\d$/));
      const o = clockOf()!;
      expect(o.el).toHaveTextContent('00:42');
      const seen = (isIntersecting: boolean) =>
        act(() =>
          o.cb([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver),
        );
      act(() => vi.advanceTimersByTime(2000));
      expect(o.el).toHaveTextContent('00:44');
      // The bar is too narrow for it (display: none): no more ticks…
      seen(false);
      act(() => vi.advanceTimersByTime(10_000));
      expect(o.el).toHaveTextContent('00:44');
      // …until it shows again, with the right time at once.
      seen(true);
      expect(o.el).toHaveTextContent('00:54');
      act(() => vi.advanceTimersByTime(1000));
      expect(o.el).toHaveTextContent('00:55');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('reconnecting: the bar stays, without chips', () => {
    useSessions.setState({ sessions: { s1: ssh('s1', { state: 'reconnecting' }) } });
    useLayout.setState({ layout: withSession('s1') });
    render(<StatusBar />);
    expect(screen.queryByRole('group', { name: /Показатели сервера/ })).toBeNull();
  });

  it('asks the core for tunnel states once when it knows none', async () => {
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      return cmd === 'tunnel_statuses' ? [running('a')] : [];
    });
    useTunnels.setState({ tunnels: [], statuses: {} });
    connect();
    render(<StatusBar />);
    expect(await screen.findByRole('button', { name: /Туннели: 1/ })).toBeInTheDocument();
    expect(calls.sort()).toEqual(['tunnel_statuses', 'tunnels_list']);
  });
});

describe('status bar texts', () => {
  it('user@host off port 22, the shell name for a local terminal', () => {
    expect(sessionLabel(ssh('a'))).toBe('deploy@web.example');
    const k = ssh('a').kind;
    expect(sessionLabel(ssh('a', { kind: { ...k, port: 2222 } as SessionInfo['kind'] }))).toBe(
      'deploy@web.example:2222',
    );
    expect(
      sessionLabel(ssh('a', { kind: { type: 'local', shellId: 'zsh', shellName: 'Zsh' } })),
    ).toBe('Zsh');
  });

  it('summarises only transfers in progress', () => {
    expect(transfersSummary({})).toBeNull();
    expect(transfersSummary({ a: transfer('a', { state: 'failed' }) })).toBeNull();
    expect(transfersSummary({ a: transfer('a', { size: 0, transferred: 0 }) })).toEqual({
      count: 1,
      percent: null,
    });
  });

  it('an SFTP tab shows the session it rides on', () => {
    const layout = addSftpTab(EMPTY, { profileId: 'p1', sessionId: 's7' }, { id: 't' });
    expect(activeTabSession({ ...layout, activeTab: 't' })).toBe('s7');
    expect(activeTabSession(withSession('s3'))).toBe('s3');
    expect(activeTabSession(EMPTY)).toBeNull();
  });
});
