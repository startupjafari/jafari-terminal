import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, describe, expect, it } from 'vitest';

import { setOsForTesting } from '../../app/platform';
import { useUi } from '../../stores/ui';
import { Row, Section, SettingsView } from './SettingsView';

function group() {
  cleanup();
  render(
    <Section title="Терминал" subtitle="Шрифт и прокрутка">
      <Row label="Размер шрифта">13</Row>
      <Row label="Шрифт" hint="CSS font-family">
        mono
      </Row>
    </Section>,
  );
  return screen.getByRole('region', { name: 'Терминал' });
}

describe('settings groups', () => {
  afterEach(() => setOsForTesting(null));

  it('one card with rows divided by hairlines, on every OS', () => {
    for (const os of ['macos', 'linux', 'windows'] as const) {
      setOsForTesting(os);
      const region = group();
      const body = region.querySelector('[data-group-body]')!;
      expect(body.className, os).toContain('divide-y');
      expect(body.className, os).toContain('rounded-xl');
      expect(body.children).toHaveLength(2);
    }
  });

  it('the title and purpose sit above the rows', () => {
    const region = group();
    expect(region.firstElementChild?.tagName).toBe('HEADER');
    expect(region).toHaveTextContent('Шрифт и прокрутка');
  });
});

describe('the former Settings section', () => {
  it('opens the Settings window instead and goes back to the terminals', async () => {
    const calls: { cmd: string; args: unknown }[] = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return null;
    });
    useUi.setState({ view: 'settings' });
    const { container } = render(<SettingsView />);
    expect(container).toBeEmptyDOMElement();
    await waitFor(() =>
      expect(calls.find((c) => c.cmd === 'app_open_window')?.args).toMatchObject({
        kind: 'settings',
      }),
    );
    expect(useUi.getState().view).toBe('terminals');
  });
});
