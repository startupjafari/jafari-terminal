import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoRun, AutoRunbook } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import AutomationView from './AutomationView';
import { CATALOG, profile, run, runbook, sshSession } from './fixtures';
import { useAutomationRuns } from './runs';
import { useAutomation } from './store';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

// Automation layout v5: the app-level page — list, details, runs tab.

let books: AutoRunbook[] = [];
let history: AutoRun[] = [];

/** A runbook whose second step has a condition, an expectation and goes on after a failure. */
function flowRunbook(): AutoRunbook {
  const base = runbook();
  return {
    ...base,
    description: 'Restart and check',
    parallel: 3,
    steps: [
      ...base.steps,
      {
        id: 'b',
        command: 'services.detail',
        fields: { unit: { type: 'value', value: 'nginx.service' } },
        sudo: false,
        when: { type: 'fact', check: { fact: 'running', op: 'eq', value: false } },
        expect: { fact: 'running', op: 'eq', value: true },
        continueOnFailure: true,
        note: 'Check nginx',
      },
    ],
  };
}

beforeEach(() => {
  books = [runbook()];
  history = [run()];
  mockIPC((cmd) => {
    if (cmd === 'automation_catalog') return CATALOG;
    if (cmd === 'automation_runbooks') return books;
    if (cmd === 'automation_runs') return history;
    throw new Error(`unexpected ${cmd}`);
  });
  useSessions.setState({ sessions: { s1: sshSession('s1', 'prod', 1) } } as never);
  useProfiles.setState({ profiles: [profile('prod', 'production')] });
  useAutomation.setState({ catalog: [], runbooks: [], loaded: false, error: null });
  useAutomationRuns.setState({ byId: {}, loaded: false });
});

const page = () =>
  render(
    <TooltipProvider>
      <AutomationView />
    </TooltipProvider>,
  );

const list = () => screen.getByRole('grid', { name: 'Сценарии' });
const rowOf = (name: string) =>
  within(list())
    .getAllByRole('row')
    .find((r) => r.hasAttribute('data-row-id') && r.textContent?.includes(name))!;
const pick = (name: string) => {
  fireEvent.mouseDown(rowOf(name), { button: 0 });
  fireEvent.click(rowOf(name), { button: 0 });
};
const headers = () =>
  within(list())
    .getAllByRole('columnheader')
    .map((h) => h.textContent);

describe('automation page: runbooks', () => {
  it('lists runbooks on the whole width with the wide columns while nothing is selected', async () => {
    page();
    await waitFor(() => expect(rowOf('Deploy')).toBeTruthy());
    expect(headers()).toEqual(
      expect.arrayContaining(['Описание', 'Шагов', 'Последний запуск', 'Время запуска']),
    );
    // No details pane without a selection.
    expect(screen.queryByRole('region', { name: 'Шаги' })).not.toBeInTheDocument();
  });

  it('shows the selected runbook: summary, ordered steps with badges, parameters, its runs', async () => {
    books = [flowRunbook()];
    page();
    await waitFor(() => expect(rowOf('Deploy')).toBeTruthy());
    pick('Deploy');

    // Beside the details the list narrows to three columns (no sideways scroll).
    expect(headers()).toEqual(['Сценарий', 'Шагов', 'Последний запуск']);

    const summary = screen.getByLabelText('Сводка сценария');
    expect(summary).toHaveTextContent('Порядок:до 3 серверов одновременно');
    expect(summary).toHaveTextContent('с ошибками');
    expect(screen.getByText('Restart and check')).toBeInTheDocument();
    expect(screen.getByRole('toolbar', { name: 'Действия сценария «Deploy»' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Запустить' })).toBeInTheDocument();

    const steps = screen.getByRole('region', { name: 'Шаги' });
    const items = within(steps).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName('Шаг 1: Перезапустить службу');
    expect(items[0]).toHaveTextContent('{unit}');
    expect(within(items[0]!).getByText('sudo')).toBeInTheDocument();
    expect(within(items[0]!).getByText('осторожно')).toBeInTheDocument();
    expect(items[1]).toHaveAccessibleName('Шаг 2: Check nginx');
    expect(items[1]).toHaveTextContent('nginx.service');
    expect(within(items[1]!).getByText('только чтение')).toBeInTheDocument();
    expect(
      within(items[1]!).getByText('если у предыдущего шага работает = false'),
    ).toBeInTheDocument();
    expect(within(items[1]!).getByText('ожидать: работает = true')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Продолжать при ошибке')).toBeInTheDocument();

    const params = screen.getByRole('region', { name: 'Параметры' });
    expect(params).toHaveTextContent('Unit');
    expect(params).toHaveTextContent('текст');

    const runs = screen.getByRole('region', { name: 'Запуски сценария' });
    fireEvent.click(within(runs).getByRole('button', { name: /с ошибками/ }));
    // The run opens on the «Запуски» tab.
    expect(await screen.findAllByRole('region', { name: 'Запуск «Deploy»' })).not.toHaveLength(0);
    expect(screen.getByRole('button', { name: /^Запуски/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('says a runbook never ran and has no parameters', async () => {
    books = [runbook({ params: [] })];
    history = [];
    page();
    await waitFor(() => expect(rowOf('Deploy')).toBeTruthy());
    pick('Deploy');
    expect(screen.getByRole('region', { name: 'Параметры' })).toHaveTextContent(
      'Параметров нет: все значения заданы в шагах',
    );
    expect(
      within(screen.getByRole('region', { name: 'Запуски сценария' })).getByText(
        'Ещё не запускался',
      ),
    ).toBeInTheDocument();
  });

  it('opens the editor in the details pane', async () => {
    page();
    await waitFor(() => expect(rowOf('Deploy')).toBeTruthy());
    pick('Deploy');
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    expect(screen.getByRole('region', { name: 'Изменить' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Сводка сценария')).not.toBeInTheDocument();
  });

  it('tells «no runbooks» from «nothing found»', async () => {
    books = [];
    page();
    expect(await screen.findByText('Сценариев пока нет')).toBeInTheDocument();

    books = [runbook()];
    useAutomation.setState({ runbooks: books });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Фильтр сценариев' }), {
      target: { value: 'zzz' },
    });
    expect(await screen.findByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    await waitFor(() => expect(rowOf('Deploy')).toBeTruthy());
  });
});

describe('automation page: runs', () => {
  it('shows the history alone, and a picked run beside it as an equal half', async () => {
    const { container } = page();
    fireEvent.click(await screen.findByRole('button', { name: /^Запуски/ }));
    const grid = await screen.findByRole('grid', { name: 'История запусков' });
    expect(screen.queryByRole('region', { name: 'Запуск «Deploy»' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole('row')
          .some((r) => r.hasAttribute('data-row-id')),
      ).toBe(true),
    );
    const row = within(grid)
      .getAllByRole('row')
      .find((r) => r.hasAttribute('data-row-id'))!;
    const split = () => container.querySelector('[data-slot="panel-grid"]')!;
    // The server section's split: a PanelGrid of two equal columns, the history first.
    expect(split()).toHaveAttribute('data-cols', '2');
    expect(split().children).toHaveLength(1);
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row, { button: 0 });
    const details = screen.getByRole('region', { name: 'Запуск «Deploy»' });
    expect(split().children).toHaveLength(2);
    expect(split().lastElementChild).toBe(details);
    fireEvent.click(within(details).getByRole('button', { name: 'Закрыть результаты запуска' }));
    expect(screen.queryByRole('region', { name: 'Запуск «Deploy»' })).toBeNull();
    expect(split().children).toHaveLength(1);
  });

  it('tells «no runs» from «nothing found» and resets the filter', async () => {
    page();
    fireEvent.click(await screen.findByRole('button', { name: /^Запуски/ }));
    const grid = await screen.findByRole('grid', { name: 'История запусков' });
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole('row')
          .some((r) => r.hasAttribute('data-row-id')),
      ).toBe(true),
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Фильтр запусков' }), {
      target: { value: 'zzz' },
    });
    expect(await screen.findByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole('row')
          .some((r) => r.hasAttribute('data-row-id')),
      ).toBe(true),
    );
  });
});
