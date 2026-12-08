import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionPreview, PackageOverview, PackagePlan } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { fakeCapabilities } from '../../../test/fakeCore';
import { useCapabilities } from '../capabilities';
import { ConfirmOperationHost } from '../ConfirmOperation';
import PackagesSection from './PackagesSection';

vi.mock('@tauri-apps/api/menu', () => import('../../../test/nativeMenu'));

const OVERVIEW: PackageOverview = {
  manager: 'apt',
  installed: [
    {
      name: 'nginx',
      version: '1.22.1-9',
      arch: 'amd64',
      summary: 'small web server',
      sizeKib: 1200,
    },
    { name: 'curl', version: '7.88.1-10', arch: 'amd64', summary: 'URL tool', sizeKib: 500 },
  ],
  updates: [
    {
      name: 'curl',
      current: '7.88.1-10',
      available: '7.88.1-10+deb12u8',
      arch: 'amd64',
      repo: 'bookworm-security',
    },
  ],
  updatesError: null,
  canRefresh: true,
  canUpgradeSelected: true,
  truncated: false,
};

const PLAN: PackagePlan = {
  kind: 'upgrade',
  targets: [],
  items: [
    { name: 'curl', action: 'upgrade', version: '7.88.1-10+deb12u8' },
    { name: 'libcurl4', action: 'upgrade', version: '7.88.1-10+deb12u8' },
  ],
  error: null,
  output: 'Inst curl [7.88.1-10] (7.88.1-10+deb12u8 Debian-Security:12/stable-security [amd64])',
};

const PREVIEW: ActionPreview = {
  command: 'pkg.upgrade',
  label: 'Обновление пакетов',
  danger: 'destructive',
  preview: 'DEBIAN_FRONTEND=noninteractive apt-get -y upgrade',
  sudo: false,
  targets: [
    {
      sessionId: 's1',
      profileId: 'p1',
      profileName: 'web',
      address: 'deploy@web1:22',
      environment: 'none',
    },
  ],
};

let calls: { cmd: string; args: Record<string, unknown> }[];

beforeEach(() => {
  calls = [];
  useCapabilities.setState({
    bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'root' }) } },
  });
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args });
    switch (cmd) {
      case 'pkg_overview':
        return OVERVIEW;
      case 'pkg_plan':
        return PLAN;
      case 'pkg_change':
        if (!args.confirmed) {
          throw { code: 'remote.confirmation_required', message: 'confirm', details: PREVIEW };
        }
        return { stdout: '', stderr: '', exitCode: 0, durationMs: 10, truncated: false };
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
});

function setup() {
  return render(
    <TooltipProvider>
      <PackagesSection sessionId="s1" tabId="t1" />
      <ConfirmOperationHost />
    </TooltipProvider>,
  );
}

describe('Packages section', () => {
  it('shows the installed packages and the update count', async () => {
    setup();
    expect(await screen.findByText('nginx')).toBeInTheDocument();
    expect(screen.getByText('apt')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Обновления/ }));
    expect(await screen.findByText('Доступно обновлений: 1')).toBeInTheDocument();
    expect(screen.getByText('bookworm-security')).toBeInTheDocument();
  });

  it('plans an upgrade with a dry run, then runs it after the confirmation', async () => {
    setup();
    await screen.findByText('nginx');
    fireEvent.click(screen.getByRole('button', { name: /^Обновления/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Обновить всё' }));
    const dialog = await screen.findByRole('dialog', { name: 'Обновление всех пакетов' });
    expect(await within(dialog).findByText('libcurl4')).toBeInTheDocument();
    expect(within(dialog).getByText('Будут обновлены (2)')).toBeInTheDocument();
    // nothing has changed yet: only the dry run ran
    expect(calls.map((c) => c.cmd)).not.toContain('pkg_change');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Продолжить' }));
    expect(await screen.findByText(PREVIEW.preview)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Выполнить' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'pkg_change').map((c) => c.args.confirmed)).toEqual([
        false,
        true,
      ]),
    );
    const change = calls.find((c) => c.cmd === 'pkg_change')!.args;
    expect(change).toMatchObject({ sessionId: 's1', kind: 'upgrade', packages: [] });
    // the core builds the command line: the UI sends no shell text
    expect(JSON.stringify(change)).not.toContain('apt-get');
  });
});
