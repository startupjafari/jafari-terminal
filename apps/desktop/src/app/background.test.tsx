import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import type { Settings } from '@jafari-terminal/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SettingsPane } from '../features/settings/panes';
import { useSettings } from '../stores/settings';
import { installFakeCore } from '../test/fakeCore';
import { runAction } from './actions';
import {
  QUIT_REQUESTED_EVENT,
  RUN_IN_BACKGROUND_LABEL,
  markQuit,
  runInBackgroundHint,
} from './background';
import { setOsForTesting } from './platform';

function generalPane() {
  const core = installFakeCore();
  const settings = core.settings();
  useSettings.setState({ settings });
  render(<SettingsPane id="general" settings={settings} />);
  return core;
}

describe('background mode setting', () => {
  beforeEach(() => useSettings.setState({ settings: null }));
  afterEach(() => setOsForTesting(null));

  it('is a switch in «Завершение работы», off by default, saved at once', async () => {
    setOsForTesting('windows');
    const core = generalPane();
    const toggle = screen.getByRole('switch', { name: RUN_IN_BACKGROUND_LABEL });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    const section = screen.getByRole('region', { name: 'Завершение работы' });
    expect(section).toContainElement(toggle);
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(core.settings().runInBackground).toBe(true));
    // The rest of the document is sent along unchanged.
    const saved = core.calls.find((c) => c.cmd === 'settings_save')?.args as {
      settings: Settings;
    };
    expect(saved.settings).toMatchObject({ runInBackground: true, confirmCloseWithSessions: true });
  });

  it('says where the icon lives on each OS; on Linux, that GNOME needs AppIndicator', () => {
    setOsForTesting('linux');
    generalPane();
    expect(screen.getByText(runInBackgroundHint('linux'))).toBeInTheDocument();
    expect(runInBackgroundHint('linux')).toMatch(/GNOME.*AppIndicator/);
    expect(runInBackgroundHint('linux')).toMatch(/закрывается как обычно/);
    expect(runInBackgroundHint('windows')).toMatch(/области уведомлений/);
    expect(runInBackgroundHint('macos')).toMatch(/строке меню и в Dock/);
    for (const os of ['linux', 'windows', 'macos'] as const) {
      expect(runInBackgroundHint(os)).toMatch(/^Закрытие окна не останавливает туннели/);
    }
  });
});

describe('quit vs close', () => {
  function shell() {
    const calls: { cmd: string; args: unknown }[] = [];
    mockWindows('main');
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return null;
    });
    return calls;
  }

  it('«Выход» tells the shell first, then asks to close (session question included)', async () => {
    const calls = shell();
    await runAction({ type: 'quit' });
    const order = calls.map((c) => c.cmd);
    expect(order).toEqual(['plugin:event|emit', 'plugin:window|close']);
    expect(calls[0]!.args).toMatchObject({ event: QUIT_REQUESTED_EVENT });
    expect(order).not.toContain('plugin:window|destroy');
  });

  it('closing the window is not a quit: background mode may keep the tunnels', async () => {
    const calls = shell();
    await runAction({ type: 'closeWindow' });
    expect(calls.map((c) => c.cmd)).toEqual(['plugin:window|close']);
  });

  it('a shell that cannot hear the request does not stop the quit', async () => {
    mockIPC(() => {
      throw new Error('no event plugin');
    });
    await expect(markQuit()).resolves.toBeUndefined();
  });
});
