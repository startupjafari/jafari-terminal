import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvailableUpdate } from '@jafari-terminal/shared-types';

const ipc = vi.hoisted(() => ({
  updateCheck: vi.fn(),
  updateInstall: vi.fn(),
  updateOpenReleases: vi.fn(),
  appInfo: vi.fn(),
  settingsSave: vi.fn(),
}));
vi.mock('../../ipc/api', () => ({ api: ipc }));
vi.mock('../../ipc/events', () => ({
  onUpdateProgress: () => Promise.resolve(() => {}),
  onCoreEvent: () => Promise.resolve(() => {}),
}));

import { TooltipProvider } from '../../shared/ui/tooltip';
import { defaultSettings } from '../../test/fakeCore';
import { useSettings } from '../../stores/settings';
import { UpdateDialog, progressText } from './UpdateDialog';
import { UpdatesPane } from './UpdatesPane';
import { resetUpdates, useUpdates } from './store';

const offer = (install: AvailableUpdate['install']): AvailableUpdate => ({
  version: '1.0.1',
  notes: '- Быстрее открываются вкладки',
  date: '2026-12-20T10:00:00Z',
  install,
});

function show(install: AvailableUpdate['install']) {
  useUpdates.setState({
    phase: 'available',
    currentVersion: '1.0.0',
    update: offer(install),
    dialogOpen: true,
  });
  return render(
    <TooltipProvider>
      <UpdateDialog />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  resetUpdates();
  for (const f of Object.values(ipc)) f.mockReset();
  ipc.appInfo.mockResolvedValue({ version: '1.0.0' });
  useSettings.setState({ settings: defaultSettings() });
});

describe('UpdateDialog', () => {
  it('offers to install and restart, with the notes and the versions', async () => {
    ipc.updateInstall.mockResolvedValue(null);
    show('automatic');
    expect(screen.getByRole('dialog', { name: 'Доступна версия 1.0.1' })).toBeInTheDocument();
    expect(screen.getByText(/Установлена 1\.0\.0/)).toBeInTheDocument();
    expect(screen.getByLabelText('Что нового')).toHaveTextContent('Быстрее открываются вкладки');
    expect(screen.getByText(/закроет все терминалы, SSH-сессии и туннели/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Установить и перезапустить' }));
    await waitFor(() => expect(ipc.updateInstall).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Приложение перезапустится само/)).toBeVisible());
  });

  it('a portable copy is sent to the download page instead', () => {
    ipc.updateOpenReleases.mockResolvedValue(null);
    show('manualPortable');
    expect(screen.queryByRole('button', { name: 'Установить и перезапустить' })).toBeNull();
    expect(screen.getByText(/Portable-версия обновляется вручную/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть страницу загрузки' }));
    expect(ipc.updateOpenReleases).toHaveBeenCalledTimes(1);
  });

  it('skipping a version saves it and closes the dialog', async () => {
    ipc.settingsSave.mockImplementation((s) => Promise.resolve(s));
    show('automatic');
    fireEvent.click(screen.getByRole('button', { name: 'Пропустить версию' }));
    await waitFor(() => expect(useUpdates.getState().dialogOpen).toBe(false));
    expect(ipc.settingsSave.mock.calls[0]![0].updates.skippedVersion).toBe('1.0.1');
  });

  it('formats download progress', () => {
    expect(progressText(null)).toBe('Подготовка…');
    expect(progressText({ downloaded: 1024 * 1024 * 3, total: 1024 * 1024 * 12 })).toBe(
      '3 из 12 МБ',
    );
    expect(progressText({ downloaded: 1024 * 1024 * 1.5, total: null })).toBe('1,5 МБ');
  });
});

describe('Настройки → Обновления', () => {
  it('checks when opened and reports the latest version', async () => {
    ipc.updateCheck.mockResolvedValue({ currentVersion: '1.0.0', available: null });
    const s = defaultSettings();
    render(
      <TooltipProvider>
        <UpdatesPane settings={s} onChange={() => Promise.resolve(true)} />
      </TooltipProvider>,
    );
    expect(await screen.findByText(/Установлена последняя версия/)).toBeInTheDocument();
    expect(ipc.updateCheck).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Проверить сейчас' }));
    await waitFor(() => expect(ipc.updateCheck).toHaveBeenCalledTimes(2));
  });

  it('offers the found version and can forget a skipped one', async () => {
    ipc.updateCheck.mockResolvedValue({
      currentVersion: '1.0.0',
      available: offer('automatic'),
    });
    const onChange = vi.fn(() => Promise.resolve(true));
    const s = defaultSettings();
    render(
      <TooltipProvider>
        <UpdatesPane
          settings={{ ...s, updates: { checkAutomatically: true, skippedVersion: '1.0.1' } }}
          onChange={onChange}
        />
      </TooltipProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Подробнее и установка…' }));
    expect(useUpdates.getState().dialogOpen).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Напоминать снова' }));
    expect(onChange).toHaveBeenCalledWith({ updates: { skippedVersion: '' } });
  });
});
