import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AutoCommand, AutoRunbookInput } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../shared/ui/tooltip';
import { CATALOG } from './fixtures';
import { RunbookEditor } from './RunbookEditor';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

// A command with a number field, a list and more than two facts (so «Ожидать результат»).
const PORT_CHECK = {
  command: 'net.port_check',
  label: 'Port check',
  module: 'network',
  kind: 'read',
  danger: 'safe',
  local: false,
  fields: [
    { name: 'host', required: true, kind: { type: 'text' }, default: null },
    { name: 'ports', required: true, kind: { type: 'list' }, default: null },
    { name: 'timeoutMs', required: false, kind: { type: 'number', min: 100 }, default: 3000 },
  ],
  facts: [
    { name: 'allOpen', kind: 'bool' },
    { name: 'open', kind: 'number' },
    { name: 'closed', kind: 'number' },
  ],
} as unknown as AutoCommand;

const EDITOR_CATALOG: AutoCommand[] = [...CATALOG, PORT_CHECK];

/** A typical runbook: a parameter, a bound field, sudo, a condition, a check, a note. */
function typical(): AutoRunbookInput {
  return {
    name: 'Deploy',
    description: 'Restart and check',
    parallel: 2,
    params: [{ name: 'unit', label: 'Unit', kind: 'text', default: null }],
    steps: [
      {
        id: 'a',
        command: 'services.restart',
        fields: { unit: { type: 'param', name: 'unit' } },
        sudo: true,
        when: { type: 'always' },
        expect: null,
        continueOnFailure: false,
        note: 'main',
      },
      {
        id: 'b',
        command: 'net.port_check',
        fields: {
          host: { type: 'value', value: '127.0.0.1' },
          ports: { type: 'value', value: ['80', '443'] },
        },
        sudo: false,
        when: { type: 'prevOk' },
        expect: { fact: 'allOpen', op: 'eq', value: true },
        continueOnFailure: true,
        note: '',
      },
    ],
  };
}

function renderEditor(initial: AutoRunbookInput) {
  const onSave = vi.fn(async (_input: AutoRunbookInput) => {});
  render(
    <TooltipProvider>
      <RunbookEditor
        catalog={EDITOR_CATALOG}
        initial={initial}
        onSave={onSave}
        onCancel={vi.fn()}
      />
    </TooltipProvider>,
  );
  return { onSave };
}

const step = (n: number, name: string) =>
  screen.getByRole('listitem', { name: `Шаг ${n}: ${name}` });

describe('runbook editor', () => {
  it('collapses steps to a summary line and opens them one by one or all at once', () => {
    renderEditor(typical());
    const first = step(1, 'Перезапустить службу');
    const second = step(2, 'Проверить порты');
    // Valid steps of a multi-step runbook start collapsed, with their key values shown.
    expect(within(first).queryByRole('switch', { name: 'Через sudo' })).toBeNull();
    expect(within(first).getByText(/Служба \(юнит\): параметр «Unit» · main/)).toBeInTheDocument();
    expect(within(second).getByText(/Хост: 127\.0\.0\.1 · Порты: 80, 443/)).toBeInTheDocument();
    expect(within(first).getByText('sudo')).toBeInTheDocument();
    expect(within(second).getByText('условие')).toBeInTheDocument();
    expect(within(second).getByText('проверка')).toBeInTheDocument();

    const open = within(first).getByRole('button', { name: 'Развернуть шаг' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(open);
    expect(within(first).getByRole('switch', { name: 'Через sudo' })).toBeChecked();
    expect(within(first).getByRole('button', { name: 'Свернуть шаг' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(second).queryByRole('textbox', { name: 'Хост' })).toBeNull();

    // One open → «Свернуть все»; then «Развернуть все» opens every step.
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть все' }));
    expect(within(first).queryByRole('switch', { name: 'Через sudo' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть все' }));
    expect(within(first).getByRole('switch', { name: 'Через sudo' })).toBeInTheDocument();
    expect(within(second).getByRole('textbox', { name: 'Хост' })).toHaveValue('127.0.0.1');
    expect(within(second).getByRole('switch', { name: 'Ожидать результат' })).toBeChecked();
    expect(within(second).getByRole('group', { name: 'Ожидать результат' })).toBeInTheDocument();
  });

  it('opens and marks a step that needs fixing', () => {
    const input = typical();
    input.steps[1] = { ...input.steps[1]!, fields: {} };
    renderEditor(input);
    const second = step(2, 'Проверить порты');
    expect(within(second).getByText('нужно исправить')).toBeInTheDocument();
    expect(within(second).getByText('Не заполнено: Хост')).toBeInTheDocument();
    expect(within(second).getByRole('textbox', { name: 'Хост' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    // The valid one stays collapsed; the footer counts what to fix.
    expect(within(step(1, 'Перезапустить службу')).queryByText('нужно исправить')).toBeNull();
    expect(screen.getByText('Шагов, которые нужно исправить: 1')).toBeInTheDocument();
  });

  it('adds a step from the picker with its placeholder shown, and opens it', () => {
    renderEditor(typical());
    const picker = screen.getByRole('combobox', { name: 'Какой шаг добавить' });
    expect(picker).toHaveTextContent('Какой шаг добавить');
    const add = screen.getByRole('button', { name: 'Добавить шаг' });
    expect(add).toBeDisabled();

    fireEvent.keyDown(picker, { key: 'Enter' });
    fireEvent.click(screen.getByRole('option', { name: 'Проверить состояние службы' }));
    expect(add).toBeEnabled();
    fireEvent.click(add);

    const third = step(3, 'Проверить состояние службы');
    expect(within(third).getByRole('button', { name: 'Свернуть шаг' })).toBeInTheDocument();
    expect(within(third).getByRole('combobox', { name: 'Откуда значение' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Какой шаг добавить' })).toHaveTextContent(
      'Какой шаг добавить',
    );
  });

  it('saves the same input as before: unchanged after collapsing, edits land as before', async () => {
    const { onSave } = renderEditor(typical());
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть все' }));
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть все' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0]).toEqual(typical());

    // Edits: a typed value, the number field, a switch, a parameter default.
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть все' }));
    const second = step(2, 'Проверить порты');
    fireEvent.change(within(second).getByRole('textbox', { name: 'Хост' }), {
      target: { value: '192.0.2.1' },
    });
    fireEvent.change(within(second).getByRole('spinbutton', { name: 'Тайм-аут, мс' }), {
      target: { value: '500' },
    });
    fireEvent.click(within(second).getByRole('switch', { name: 'Продолжать при ошибке' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Значение по умолчанию' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'По умолчанию' }), {
      target: { value: 'nginx.service' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    const want = typical();
    want.params[0]!.default = 'nginx.service';
    want.steps[1] = {
      ...want.steps[1]!,
      fields: {
        ...want.steps[1]!.fields,
        host: { type: 'value', value: '192.0.2.1' },
        timeoutMs: { type: 'value', value: 500 },
      },
      continueOnFailure: false,
    };
    expect(onSave.mock.calls[1]![0]).toEqual(want);
  });
});
