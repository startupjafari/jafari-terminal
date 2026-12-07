import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ActionPreview } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { ConfirmOperationHost, runConfirmed } from './ConfirmOperation';

const preview = (over: Partial<ActionPreview> = {}): ActionPreview => ({
  command: 'service.restart',
  label: 'Перезапуск службы',
  danger: 'caution',
  preview: 'systemctl restart nginx.service',
  sudo: true,
  targets: [
    {
      sessionId: 's1',
      profileId: 'p1',
      profileName: 'web-01',
      address: 'deploy@web1:22',
      environment: 'staging',
    },
  ],
  ...over,
});

const refusal = (p: ActionPreview) => ({
  code: 'remote.confirmation_required',
  message: 'this action must be confirmed',
  details: p,
});

function host() {
  render(
    <TooltipProvider>
      <ConfirmOperationHost />
    </TooltipProvider>,
  );
}

describe('runConfirmed', () => {
  it('shows what will run where, then runs it confirmed', async () => {
    host();
    const calls: boolean[] = [];
    const result = runConfirmed(async (confirmed) => {
      calls.push(confirmed);
      if (!confirmed) throw refusal(preview());
      return 'done';
    });
    expect(await screen.findByText('systemctl restart nginx.service')).toBeInTheDocument();
    expect(screen.getByText('deploy@web1:22')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Staging' })).toBeInTheDocument();
    expect(screen.getByText(/с правами root/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Выполнить' }));
    expect(await result).toBe('done');
    expect(calls).toEqual([false, true]);
  });

  it('declining runs nothing', async () => {
    host();
    const calls: boolean[] = [];
    const result = runConfirmed(async (confirmed) => {
      calls.push(confirmed);
      throw refusal(preview());
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Отмена' }));
    expect(await result).toBeNull();
    expect(calls).toEqual([false]);
  });

  it('a destructive action on production needs the server name typed', async () => {
    host();
    const p = preview({
      danger: 'destructive',
      targets: [{ ...preview().targets[0]!, environment: 'production' }],
    });
    const result = runConfirmed(async (confirmed) => {
      if (!confirmed) throw refusal(p);
      return 1;
    });
    expect(await screen.findByText('Действие на Production')).toBeInTheDocument();
    const run = screen.getByRole('button', { name: 'Выполнить' });
    expect(run).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'web-0' } });
    expect(run).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'web-01' } });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    expect(await result).toBe(1);
  });

  it('other errors pass through untouched', async () => {
    await expect(
      runConfirmed(async () => {
        throw { code: 'remote.timeout', message: 'slow' };
      }),
    ).rejects.toMatchObject({ code: 'remote.timeout' });
  });
});
