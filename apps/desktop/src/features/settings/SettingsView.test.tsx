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

  it('one panel with rows divided by hairlines, on every OS', () => {
    for (const os of ['macos', 'linux', 'windows'] as const) {
      setOsForTesting(os);
      const region = group();
      // The group is a panel (ADR-0035 §8): the card is the region itself.
      expect(region.dataset.slot, os).toBe('panel');
      const body = region.querySelector('[data-group-body]')!;
      expect(body.className, os).toContain('divide-y');
      expect(body.children).toHaveLength(2);
    }
  });

  it('the title and purpose sit in the panel header, above the rows', () => {
    const region = group();
    const header = region.querySelector('header')!;
    expect(header.dataset.slot).toBe('panel-header');
    expect(header).toHaveTextContent('Шрифт и прокрутка');
    const body = region.querySelector('[data-group-body]')!;
    expect(header.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
