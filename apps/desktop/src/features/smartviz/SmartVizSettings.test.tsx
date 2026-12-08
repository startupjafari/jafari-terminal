import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { clearMocks } from '@tauri-apps/api/mocks';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setLocale } from '../../shared/i18n';
import { useSettings } from '../../stores/settings';
import { installFakeCore } from '../../test/fakeCore';
import { SettingsPane } from '../settings/panes';
import { VIZ_KINDS } from './match';
import { SmartVizSettingsSection } from './SmartVizSettings';

afterEach(() => {
  setLocale('ru');
  clearMocks();
});

describe('Smart visualization settings', () => {
  it('turns visualization off and mutes single commands', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SmartVizSettingsSection
        value={{ enabled: true, muted: ['docker.ps'] }}
        onChange={onChange}
      />,
    );
    const group = screen.getByRole('region', { name: 'Визуализация команд' });
    const toggle = within(group).getByRole('switch', { name: 'Предлагать открыть в разделе' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenLastCalledWith({ enabled: false });

    const boxes = within(group).getAllByRole('checkbox');
    expect(boxes).toHaveLength(VIZ_KINDS.length);
    const ps = within(group).getByRole('checkbox', { name: 'Docker — контейнеры (docker ps)' });
    expect(ps).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(ps);
    expect(onChange).toHaveBeenLastCalledWith({ muted: [] });
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Файлы (ls -la)' }));
    expect(onChange).toHaveBeenLastCalledWith({ muted: ['docker.ps', 'files.ls'] });

    // Off: the list cannot be changed (it would not matter).
    rerender(<SmartVizSettingsSection value={{ enabled: false, muted: [] }} onChange={onChange} />);
    for (const b of screen.getAllByRole('checkbox')) expect(b).toBeDisabled();
  });

  it('keeps and shows kinds from another build; defaults when the group is missing', () => {
    render(
      <SmartVizSettingsSection
        value={{ enabled: true, muted: ['future.kind'] }}
        onChange={() => {}}
      />,
    );
    expect(screen.getByText('Из другой версии: future.kind')).toBeInTheDocument();
    render(<SmartVizSettingsSection value={undefined} onChange={() => {}} />);
    expect(
      screen.getAllByRole('switch', { name: 'Предлагать открыть в разделе' })[1],
    ).toHaveAttribute('aria-checked', 'true');
  });

  it('is in Settings → Терминал and saves through the core', async () => {
    const core = installFakeCore();
    await useSettings.getState().load();
    const Pane = () => {
      const settings = useSettings((s) => s.settings);
      return settings ? <SettingsPane id="terminal" settings={settings} /> : null;
    };
    render(<Pane />);
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Сеть — порты (ss -tulpn)' }));
    });
    expect(core.settings().smartViz).toEqual({ enabled: true, muted: ['net.ports'] });
    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Предлагать открыть в разделе' }));
    });
    // Nested patches merge: the muted list stays.
    expect(core.settings().smartViz).toEqual({ enabled: false, muted: ['net.ports'] });
  });

  it('has English strings', () => {
    setLocale('en');
    render(<SmartVizSettingsSection value={{ enabled: true, muted: [] }} onChange={() => {}} />);
    expect(
      screen.getByRole('switch', { name: 'Suggest opening in a section' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'Network — ports (ss -tulpn)' }),
    ).toBeInTheDocument();
  });
});
