import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useUi } from '../../stores/ui';
import { useCapabilities } from '../server/capabilities';
import { fakeCapabilities } from '../../test/fakeCore';
import AutomationSection from './AutomationSection';
import { CATALOG, profile, run, runbook, sshSession } from './fixtures';
import { useAutomationRuns } from './runs';
import { useAutomation } from './store';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

// The server section's layout (automation layout v5): compact runbook rows over the
// history, the selected run's results as an equal half beside them.

let answers: Record<string, (args: Record<string, unknown>) => unknown> = {};

/** The core answers the section's loads with these lists. */
function serve(runbooks: AutoRunbook[] | 'pending' | 'fail', runs: AutoRun[] = []) {
  answers.automation_catalog = () => CATALOG;
  answers.automation_runbooks = () =>
    runbooks === 'pending'
      ? new Promise(() => {})
      : runbooks === 'fail'
        ? Promise.reject(new Error('core is down'))
        : runbooks;
  answers.automation_runs = () => runs;
}

beforeEach(() => {
  answers = {};
  mockIPC((cmd, payload) => {
    const answer = answers[cmd];
    if (!answer) throw new Error(`unexpected ${cmd}`);
    return answer((payload ?? {}) as Record<string, unknown>);
  });
  useSessions.setState({ sessions: { s1: sshSession('s1', 'prod', 1) } } as never);
  useProfiles.setState({ profiles: [profile('prod', 'production')] });
  useCapabilities.setState({
    bySession: { s1: { status: 'ready', caps: fakeCapabilities({ sudo: 'passwordless' }) } },
  } as never);
  useAutomation.setState({ catalog: [], runbooks: [], loaded: false, error: null });
  useAutomationRuns.setState({ byId: {}, loaded: false });
});

function show(compact = false) {
  return render(
    <TooltipProvider>
      <AutomationSection sessionId="s1" tabId="t1" compact={compact} />
    </TooltipProvider>,
  );
}

const grid = (c: HTMLElement) => c.querySelector('[data-slot="panel-grid"]')!;

describe('server automation section', () => {
  it('lists runbooks as compact rows with this server’s last run; details follow it', async () => {
    serve(
      [runbook(), runbook({ id: 'rb2', name: 'Backup', steps: [] })],
      [run({ id: 'old', startedAt: 500 }), run()],
    );
    const { container } = show();
    const list = await screen.findByRole('list', { name: 'Сценарии для запуска на этом сервере' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('Deploy')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Шагов: 1')).toBeInTheDocument();
    // This server's part of the newest run (prod failed there), not the oldest.
    const last = within(rows[0]!).getByRole('button', {
      name: /Последний запуск «Deploy» на этом сервере: с ошибками/,
    });
    expect(within(rows[1]!).getByText('Ещё не запускался')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Сценарии' })).toHaveTextContent('2');

    // Nothing selected: no details, the work column alone.
    expect(screen.queryByRole('region', { name: 'Запуск «Deploy»' })).toBeNull();
    expect(grid(container).children).toHaveLength(1);
    expect(grid(container)).toHaveAttribute('data-cols', '2');

    fireEvent.click(last);
    // One region, one name: the Panel names it, RunProgress inside is a plain column.
    const details = await screen.findByRole('region', { name: 'Запуск «Deploy»' });
    expect(screen.getAllByRole('region', { name: 'Запуск «Deploy»' })).toHaveLength(1);
    expect(grid(container).children).toHaveLength(2);
    expect(grid(container).lastElementChild).toBe(details);
    expect(within(details).getByText('Job for nginx.service failed')).toBeInTheDocument();

    // ✕ in the run's header clears the selection: the work area takes it all again.
    fireEvent.click(within(details).getByRole('button', { name: 'Закрыть результаты запуска' }));
    await waitFor(() => expect(grid(container).children).toHaveLength(1));
  });

  it('a failed history load stays in the history panel with «Повторить»', async () => {
    serve([runbook()]);
    let calls = 0;
    answers.automation_runs = () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('history is down')) : [run()];
    };
    show();
    const history = screen.getByRole('region', { name: 'История запусков' });
    expect(await within(history).findByRole('alert')).toHaveTextContent(
      'Не удалось загрузить историю запусков',
    );
    expect(within(history).queryByText('Запусков пока нет')).toBeNull();
    fireEvent.click(within(history).getByRole('button', { name: 'Повторить' }));
    await waitFor(() => expect(within(history).queryByRole('alert')).toBeNull());
    expect(calls).toBe(2);
  });

  it('runs a runbook here through the run dialog', async () => {
    serve([runbook()]);
    show();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Запустить «Deploy» на этом сервере' }),
    );
    expect(await screen.findByRole('button', { name: 'Предпросмотр' })).toBeInTheDocument();
  });

  it('first load: row skeletons in the runbooks panel, the panels already in place', () => {
    serve('pending');
    show();
    const panel = screen.getByRole('region', { name: 'Сценарии' });
    expect(within(panel).getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('region', { name: 'История запусков' })).toBeInTheDocument();
    expect(screen.queryByText('Сценариев пока нет')).toBeNull();
  });

  it('no runbooks: a compact empty block that opens the Automation page', async () => {
    serve([]);
    show();
    const panel = screen.getByRole('region', { name: 'Сценарии' });
    expect(await within(panel).findByText('Сценариев пока нет')).toBeInTheDocument();
    const open = within(panel).getAllByRole('button', { name: 'Открыть «Автоматизацию»' });
    // One action only: the header does not repeat it.
    expect(open).toHaveLength(1);
    fireEvent.click(open[0]!);
    expect(useUi.getState().view).toBe('automation');
  });

  it('a failed load stays in the runbooks panel; the history is still there', async () => {
    serve('fail');
    show();
    const panel = screen.getByRole('region', { name: 'Сценарии' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      'Не удалось загрузить сценарии',
    );
    expect(screen.getByRole('region', { name: 'История запусков' })).toBeInTheDocument();
  });

  it('compact: one column, the details stacked under the work area', async () => {
    serve([runbook()], [run()]);
    const { container } = show(true);
    expect(grid(container)).toHaveAttribute('data-cols', '1');
    fireEvent.click(
      await screen.findByRole('button', { name: /Последний запуск «Deploy» на этом сервере/ }),
    );
    await waitFor(() => expect(grid(container).children).toHaveLength(2));
  });
});
