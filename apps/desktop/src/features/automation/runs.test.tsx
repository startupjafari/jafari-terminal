import { fireEvent, render, screen, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import type { AutoRun, AutoStepRun } from '@jafari-terminal/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useCapabilities } from '../server/capabilities';
import { fakeCapabilities } from '../../test/fakeCore';
import { CATALOG, plan, profile, run, runbook, sshSession } from './fixtures';
import { RunDialog } from './RunDialog';
import { RunProgress } from './RunProgress';
import { RunsList, fittingColumns } from './RunsList';
import { useAutomationRuns } from './runs';
import { useAutomation } from './store';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

beforeEach(() => {
  mockIPC((cmd) => {
    if (cmd === 'automation_plan') return plan();
    if (cmd === 'automation_plan_discard') return null;
    throw new Error(`unexpected ${cmd}`);
  });
  useSessions.setState({
    sessions: { s1: sshSession('s1', 'prod', 1), s2: sshSession('s2', 'stage', 2) },
  } as never);
  useProfiles.setState({ profiles: [profile('prod', 'production'), profile('stage', 'staging')] });
  useCapabilities.setState({
    bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'passwordless' }) } },
  } as never);
  useAutomation.setState({ catalog: CATALOG, runbooks: [runbook()], loaded: true, error: null });
  useAutomationRuns.setState({ byId: {}, loaded: true });
});

const step = (over: Partial<AutoStepRun>): AutoStepRun => ({
  index: 0,
  stepId: 'a',
  command: 'logs.journal',
  resolved: 'logs.journal',
  status: 'ok',
  reason: null,
  exitCode: 0,
  message: '',
  needsRoot: false,
  facts: [],
  durationMs: 1200,
  ...over,
});

/** A green run on one server: a service check and a journal read that found an error. */
function journalRun(over: Partial<AutoRun> = {}): AutoRun {
  const base = run();
  return run({
    status: 'succeeded',
    targets: [
      {
        ...base.targets[0]!,
        status: 'succeeded',
        steps: [
          step({
            stepId: 'svc',
            command: 'services.detail',
            resolved: 'services.detail',
            message: 'ssh.service: active (running)',
            facts: [
              { name: 'ok', value: true },
              { name: 'activeState', value: 'active' },
              { name: 'running', value: true },
              { name: 'exitCode', value: 0 },
            ],
            durationMs: 300,
          }),
          step({
            index: 1,
            stepId: 'log',
            message: 'error: kex_exchange_identification: Connection closed by remote host',
            facts: [
              { name: 'ok', value: true },
              { name: 'lines', value: 1 },
              { name: 'errors', value: 1 },
              { name: 'exitCode', value: 0 },
            ],
          }),
        ],
      },
    ],
    ...over,
  });
}

const rowOf = (text: string) => screen.getByText(text).closest('[data-slot="list-row"]')!;

describe('run progress: compact steps and diagnostics', () => {
  it('tells a command that ran from the errors it found, and opens that step', () => {
    render(<RunProgress run={journalRun()} />);
    // The run is «успешно» and, apart from it, has one warning.
    const header = screen.getByRole('banner');
    expect(within(header).getByText('успешно')).toBeInTheDocument();
    expect(within(header).getByText('1 предупреждение')).toBeInTheDocument();

    // The journal step: green «команда выполнена», amber «найдены ошибки: 1», open.
    const log = rowOf('Проверить системный журнал');
    expect(log).toHaveAttribute('aria-expanded', 'true');
    expect(log).toHaveAttribute('data-warning', 'true');
    expect(within(log as HTMLElement).getByText('команда выполнена')).toBeInTheDocument();
    expect(within(log as HTMLElement).getByText('найдены ошибки: 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Вывод сервера')).toHaveTextContent(/kex_exchange_identification/);
  });

  it('keeps a clean step to one line with its words, opening it on click or Enter', () => {
    render(<RunProgress run={journalRun()} />);
    const svc = rowOf('ssh.service: active (running)');
    expect(svc).toHaveAttribute('aria-expanded', 'false');
    expect(svc).not.toHaveAttribute('data-warning');
    expect(screen.getAllByLabelText('Вывод сервера')).toHaveLength(1);
    fireEvent.click(svc);
    expect(svc).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByLabelText('Вывод сервера')).toHaveLength(2);
    // The facts and the technical details are there too.
    expect(screen.getByText('состояние: active')).toBeInTheDocument();
    expect(screen.getAllByText('Технические подробности').length).toBeGreaterThan(0);
    fireEvent.keyDown(svc, { key: 'Enter' });
    expect(svc).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows step lengths and «—» where there is none', () => {
    const r = journalRun();
    r.targets[0]!.steps.push(
      step({ index: 2, stepId: 'skip', status: 'skipped', reason: 'condition', durationMs: 0 }),
    );
    render(<RunProgress run={r} />);
    expect(within(rowOf('300 мс') as HTMLElement).getByText('300 мс')).toBeInTheDocument();
    expect(screen.getByText('1,2 с')).toBeInTheDocument();
    const skipped = rowOf('условие не выполнено');
    expect(within(skipped as HTMLElement).getByText('—')).toBeInTheDocument();
  });

  it('folds a clean server when another one needs a look', () => {
    const r = journalRun();
    r.targets.push({
      ...run().targets[1]!,
      steps: [step({ stepId: 'ok1', message: 'fine', facts: [{ name: 'errors', value: 0 }] })],
    });
    render(<RunProgress run={r} />);
    const stage = screen.getByRole('region', { name: 'stage' });
    const toggle = within(stage).getByRole('button', { expanded: false });
    expect(within(stage).queryByText('fine')).toBeNull();
    fireEvent.click(toggle);
    expect(within(stage).getByText('fine')).toBeInTheDocument();
    // The server with the warning is open.
    const prod = screen.getByRole('region', { name: 'prod' });
    expect(within(prod).getAllByRole('button')[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows a running step and keeps Stop in the fixed header', () => {
    const r = journalRun({ status: 'running', finishedAt: null });
    r.targets[0]!.status = 'running';
    r.targets[0]!.steps[1] = step({ index: 1, stepId: 'log', status: 'running', durationMs: 0 });
    render(<RunProgress run={r} />);
    expect(screen.getByText('выполняется')).toBeInTheDocument();
    expect(
      within(screen.getByRole('banner')).getByRole('button', { name: 'Остановить' }),
    ).toBeInTheDocument();
    expect(within(screen.getByRole('banner')).queryByText(/предупрежд/)).toBeNull();
  });
});

describe('runs list', () => {
  it('marks a run with warnings next to its state, with a short result header', () => {
    render(
      <RunsList runs={[journalRun(), run({ id: 'run2' })]} selected={null} onSelect={vi.fn()} />,
    );
    expect(screen.getByRole('columnheader', { name: /Итог/ })).toBeInTheDocument();
    const mark = screen.getByRole('img', { name: '1 предупреждение' });
    expect(mark.closest('[role="row"]')).toHaveTextContent('успешно');
    expect(screen.getAllByText('с ошибками').length).toBeGreaterThan(0);
  });

  it('shows a failed load with «Повторить», never «no runs»', () => {
    const onRetry = vi.fn();
    render(
      <RunsList
        runs={[]}
        selected={null}
        onSelect={vi.fn()}
        error="io: broken pipe"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось загрузить историю запусков');
    expect(screen.queryByText('Запусков пока нет')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('tells «nothing found» from «no runs», with a reset', () => {
    const onClearFilter = vi.fn();
    render(
      <RunsList
        runs={[journalRun()]}
        selected={null}
        onSelect={vi.fn()}
        filterText="zzz"
        onClearFilter={onClearFilter}
      />,
    );
    expect(screen.getByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(onClearFilter).toHaveBeenCalled();
  });

  it('lets optional columns step aside instead of a sideways scroll', () => {
    const cols = [
      { id: 'runbook', width: 140 },
      { id: 'status', width: 148 },
      { id: 'servers', width: 112 },
      { id: 'started', width: 116 },
      { id: 'duration', width: 120 },
      { id: 'result', width: 84 },
    ];
    const ids = (w: number) => fittingColumns(cols, w).map((c) => c.id);
    expect(ids(0)).toHaveLength(6); // not measured yet
    expect(ids(900)).toHaveLength(6);
    expect(ids(700)).toEqual(['runbook', 'status', 'started', 'duration', 'result']);
    expect(ids(600)).toEqual(['runbook', 'status', 'started', 'duration']);
    expect(ids(480)).toEqual(['runbook', 'status', 'started']);
    expect(ids(360)).toEqual(['runbook', 'status']);
  });
});

describe('run progress: close', () => {
  it('offers ✕ in its fixed header only when the host can clear the selection', () => {
    const onClose = vi.fn();
    const { rerender } = render(<RunProgress run={journalRun()} />);
    expect(screen.queryByRole('button', { name: 'Закрыть результаты запуска' })).toBeNull();
    rerender(<RunProgress run={journalRun()} onClose={onClose} />);
    fireEvent.click(
      within(screen.getByRole('banner')).getByRole('button', {
        name: 'Закрыть результаты запуска',
      }),
    );
    expect(onClose).toHaveBeenCalled();
    // The host's Panel names the region; RunProgress adds none of its own.
    expect(screen.queryByRole('region', { name: /Запуск «/ })).toBeNull();
  });
});

describe('run dialog preview', () => {
  it('keeps read-only commands one click away and changing ones open', async () => {
    const p = plan();
    p.targets[0]!.steps.push({
      ...p.targets[0]!.steps[0]!,
      index: 1,
      stepId: 'b',
      command: 'services.detail',
      resolved: 'services.detail',
      kind: 'read',
      danger: 'safe',
      preview: 'systemctl show nginx.service',
      sudo: false,
      needsConfirmation: false,
      error: { code: 'x', message: 'invalid unit: not a service name' } as never,
    });
    p.targets[0]!.steps.push({
      ...p.targets[0]!.steps[0]!,
      index: 2,
      stepId: 'c',
      command: 'services.detail',
      resolved: 'services.detail',
      kind: 'read',
      danger: 'safe',
      preview: 'systemctl show sshd.service',
      sudo: false,
      needsConfirmation: false,
      warning: 'sudoNotChosen',
    });
    mockIPC((cmd) => {
      if (cmd === 'automation_plan') return p;
      if (cmd === 'automation_plan_discard') return null;
      throw new Error(`unexpected ${cmd}`);
    });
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
    // The restart (changes the server): its command is shown from the start.
    expect(
      await screen.findByText('systemctl --no-ask-password restart nginx.service'),
    ).toBeInTheDocument();
    // A read step with an error: the error and its command are visible.
    expect(screen.getByText(/invalid unit: not a service name/)).toBeInTheDocument();
    expect(screen.getByText('systemctl show nginx.service')).toBeInTheDocument();
    // A clean read step: the warning stays, the command waits behind a click.
    expect(screen.getByText(/выбрано «без sudo»/)).toBeInTheDocument();
    expect(screen.queryByText('systemctl show sshd.service')).toBeNull();
    const show = screen.getAllByRole('button', { name: 'Показать команду' });
    expect(show).toHaveLength(1);
    fireEvent.click(show[0]!);
    expect(screen.getByText('systemctl show sshd.service')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Скрыть команду' })).toHaveLength(3);
    // The production warning stays above the plan.
    expect(screen.getByText(/Среди серверов есть production: prod/)).toBeInTheDocument();
  });
});
