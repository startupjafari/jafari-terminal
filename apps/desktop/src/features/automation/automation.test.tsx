import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useCapabilities } from '../server/capabilities';
import { fakeCapabilities } from '../../test/fakeCore';
import { CATALOG, plan, profile, run, runbook, sshSession } from './fixtures';
import { useStepOffer } from './offer';
import { RunDialog } from './RunDialog';
import { RunProgress } from './RunProgress';
import { useAutomationRuns } from './runs';
import SaveStepDialog from './SaveStepDialog';
import { useAutomation } from './store';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

let calls: { cmd: string; args: Record<string, unknown> }[] = [];
let answers: Record<string, (args: Record<string, unknown>) => unknown> = {};

beforeEach(() => {
  calls = [];
  answers = {};
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args });
    const answer = answers[cmd];
    if (!answer) throw new Error(`unexpected ${cmd}`);
    return answer(args);
  });
  useSessions.setState({
    sessions: { s1: sshSession('s1', 'prod', 1), s2: sshSession('s2', 'stage', 2) },
  } as never);
  useProfiles.setState({ profiles: [profile('prod', 'production'), profile('stage', 'staging')] });
  useCapabilities.setState({
    bySession: {
      s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'passwordless' }) },
      s2: { status: 'ready', caps: fakeCapabilities({ sudo: 'root' }) },
    },
  } as never);
  useAutomation.setState({ catalog: CATALOG, runbooks: [runbook()], loaded: true, error: null });
  useAutomationRuns.setState({ byId: {}, loaded: true });
  useStepOffer.setState({ draft: null });
});

const of = (cmd: string) => calls.filter((c) => c.cmd === cmd);

describe('run dialog', () => {
  it('plans with typed values per server, shows every step, then starts confirmed', async () => {
    answers.automation_plan = () => plan();
    answers.automation_start = () => ({ ...run(), status: 'running', finishedAt: null });
    const onStarted = vi.fn();
    render(
      <TooltipProvider>
        <RunDialog runbook={runbook()} preselect={['s1']} onClose={vi.fn()} onStarted={onStarted} />
      </TooltipProvider>,
    );
    // A required parameter left blank is refused before anything is sent.
    fireEvent.click(screen.getByRole('button', { name: 'Предпросмотр' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Заполните параметры: unit');
    expect(of('automation_plan')).toHaveLength(0);

    fireEvent.change(screen.getByRole('textbox', { name: 'Unit' }), {
      target: { value: 'nginx.service' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Предпросмотр' }));
    await screen.findByText('systemctl --no-ask-password restart nginx.service');
    // Ids and typed values only: no command line leaves the UI.
    expect(of('automation_plan')[0]!.args).toEqual({
      runbookId: 'rb1',
      params: { unit: 'nginx.service' },
      targets: [{ sessionId: 's1', sudo: { mode: 'nonInteractive' } }],
    });
    expect(screen.getByText(/Среди серверов есть production: prod/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(of('automation_start')[0]!.args).toEqual({
      planId: 'plan1',
      confirmed: true,
      typed: null,
    });
    expect(useAutomationRuns.getState().byId.run1?.status).toBe('running');
  });

  it('wants the runbook name typed for a destructive step on production', async () => {
    answers.automation_plan = () => plan({ mustType: 'Deploy' });
    answers.automation_start = () => run();
    answers.automation_plan_discard = () => null;
    render(
      <TooltipProvider>
        <RunDialog
          runbook={runbook()}
          preselect={['s1']}
          initialArgs={{ unit: 'nginx.service' }}
          onClose={vi.fn()}
          onStarted={vi.fn()}
        />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Предпросмотр' }));
    const box = await screen.findByRole('textbox', { name: /введите название сценария: Deploy/ });
    const start = screen.getByRole('button', { name: 'Запустить' });
    expect(start).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Deploy' } });
    expect(start).toBeEnabled();
    fireEvent.click(start);
    await waitFor(() => expect(of('automation_start')).toHaveLength(1));
    expect(of('automation_start')[0]!.args.typed).toBe('Deploy');
  });

  it('cannot start a plan that is not runnable, and goes back discarding it', async () => {
    answers.automation_plan = () => plan({ runnable: false });
    answers.automation_plan_discard = () => null;
    render(
      <TooltipProvider>
        <RunDialog
          runbook={runbook()}
          preselect={['s1']}
          initialArgs={{ unit: 'x.service' }}
          onClose={vi.fn()}
          onStarted={vi.fn()}
        />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Предпросмотр' }));
    expect(await screen.findByText(/Запуск невозможен/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Запустить' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    await waitFor(() => expect(of('automation_plan_discard')).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Предпросмотр' })).toBeInTheDocument();
  });
});

describe('run progress', () => {
  it('shows each server with its steps, reasons and facts; reruns a finished run', () => {
    const onRerun = vi.fn();
    render(<RunProgress run={run()} onRerun={onRerun} />);
    expect(screen.getByText('prod')).toBeInTheDocument();
    expect(screen.getByText('stage')).toBeInTheDocument();
    expect(screen.getByText('Перезапустить службу')).toBeInTheDocument();
    expect(screen.getByText('Job for nginx.service failed')).toBeInTheDocument();
    expect(screen.getByText('не удалось выполнить')).toBeInTheDocument();
    expect(screen.getByText(/успешно 1, с ошибкой 1 из 2/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Остановить' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить снова' }));
    expect(onRerun).toHaveBeenCalled();
  });

  it('stops a running run through the core', async () => {
    answers.automation_cancel = () => null;
    render(<RunProgress run={run({ status: 'running', finishedAt: null })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Остановить' }));
    await waitFor(() => expect(of('automation_cancel')[0]?.args).toEqual({ runId: 'run1' }));
  });

  it('shows only this server in the server section', () => {
    render(<RunProgress run={run()} profileId="stage" />);
    expect(screen.queryByText('prod')).toBeNull();
    expect(screen.getByText('stage')).toBeInTheDocument();
  });
});

describe('save as runbook', () => {
  it('appends the module action to an existing runbook', async () => {
    answers.automation_runbook_save = (args) => ({
      ...runbook(),
      ...(args.input as object),
      id: args.id as string,
    });
    useStepOffer.getState().open({
      command: 'services.restart',
      fields: { unit: 'nginx.service' },
      sudo: true,
    });
    render(
      <TooltipProvider>
        <SaveStepDialog />
      </TooltipProvider>,
    );
    expect(screen.getByText('Перезапустить службу')).toBeInTheDocument();
    expect(screen.getByText('Служба (юнит): nginx.service')).toBeInTheDocument();
    // A new runbook needs a name first.
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Название' }), {
      target: { value: 'Nginx' },
    });
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(of('automation_runbook_save')).toHaveLength(1));
    const { id, input } = of('automation_runbook_save')[0]!.args as {
      id: string | null;
      input: { name: string; steps: { command: string; fields: unknown; sudo: boolean }[] };
    };
    expect(id).toBeNull();
    expect(input.name).toBe('Nginx');
    expect(input.steps).toHaveLength(1);
    expect(input.steps[0]).toMatchObject({
      command: 'services.restart',
      fields: { unit: { type: 'value', value: 'nginx.service' } },
      sudo: true,
    });
    await waitFor(() => expect(useStepOffer.getState().draft).toBeNull());
  });
});
