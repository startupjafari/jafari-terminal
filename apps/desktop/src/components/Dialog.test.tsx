import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setOsForTesting, type Os } from '../app/platform';
import { Checkbox } from '../shared/ui/checkbox';
import { Dialog, DialogActions, type DialogAction } from './Dialog';

afterEach(() => setOsForTesting(null));

describe('Dialog', () => {
  it('closes on Escape even without a cancel event (WebKitGTK)', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="T" onClose={onClose}>
        <input aria-label="field" />
      </Dialog>,
    );
    fireEvent.keyDown(screen.getByLabelText('field'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('puts focus into the first field, not the close button', () => {
    render(
      <Dialog open title="T" onClose={() => {}}>
        <input aria-label="first" />
        <input aria-label="second" />
      </Dialog>,
    );
    expect(screen.getByLabelText('first')).toHaveFocus();
  });

  it('closes from its close button and is named by its title', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="Новая группа" onClose={onClose}>
        body
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Новая группа' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores a click outside, like a system modal', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="T" onClose={onClose}>
        body
      </Dialog>,
    );
    fireEvent.pointerDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

function Question({
  primary,
  onCancel = () => {},
  onClose = () => {},
  extra,
  children,
}: {
  primary: DialogAction;
  onCancel?: () => void;
  onClose?: () => void;
  extra?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <Dialog
      open
      title="Вопрос"
      onClose={onClose}
      footer={<DialogActions primary={primary} cancel={onCancel} extra={extra} />}
    >
      {children ?? <p>Текст</p>}
    </Dialog>
  );
}

const buttons = () =>
  within(screen.getByRole('dialog'))
    .getAllByRole('button')
    .map((b) => b.textContent);

describe('DialogActions', () => {
  it.each<[Os, string[]]>([
    ['windows', ['Удалить', 'Ещё', 'Отмена']],
    ['macos', ['Ещё', 'Отмена', 'Удалить']],
    ['linux', ['Ещё', 'Отмена', 'Удалить']],
  ])('orders the answers the %s way', (os, order) => {
    setOsForTesting(os);
    render(
      <Question
        primary={{ label: 'Удалить', onClick: () => {} }}
        extra={<button type="button">Ещё</button>}
      />,
    );
    expect(buttons()).toEqual(order);
  });

  it('a dialog with Cancel has no ✕; Esc runs Cancel, not onClose', () => {
    const onCancel = vi.fn();
    const onClose = vi.fn();
    render(<Question primary={{ label: 'Да' }} onCancel={onCancel} onClose={onClose} />);
    expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('⌘. cancels on macOS', () => {
    setOsForTesting('macos');
    const onCancel = vi.fn();
    render(<Question primary={{ label: 'Да' }} onCancel={onCancel} />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: '.', metaKey: true });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a custom Cancel label and accessible names', () => {
    render(
      <Dialog
        open
        title="T"
        onClose={() => {}}
        footer={
          <DialogActions
            primary={{ label: 'Закрыть', ariaLabel: 'Закрыть окно' }}
            cancel={{ label: 'Оставить', onClick: () => {} }}
          />
        }
      >
        body
      </Dialog>,
    );
    expect(screen.getByRole('button', { name: 'Закрыть окно' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Оставить' })).toBeInTheDocument();
  });

  describe('initial focus', () => {
    it.each<Os>(['macos', 'linux'])('%s: the default button', (os) => {
      setOsForTesting(os);
      render(<Question primary={{ label: 'Вставить' }} />);
      expect(screen.getByRole('button', { name: 'Вставить' })).toHaveFocus();
    });

    it('Windows: the first control, here the checkbox above the buttons', () => {
      setOsForTesting('windows');
      render(
        <Question primary={{ label: 'Закрыть' }}>
          <Checkbox aria-label="Больше не спрашивать" />
        </Question>,
      );
      expect(screen.getByRole('checkbox')).toHaveFocus();
    });

    it.each<Os>(['macos', 'linux', 'windows'])(
      '%s: neither button when the main one is destructive',
      (os) => {
        setOsForTesting(os);
        render(<Question primary={{ label: 'Выполнить', destructive: true }} />);
        expect(screen.getByRole('dialog')).toHaveFocus();
      },
    );

    it('a text field still comes first', () => {
      setOsForTesting('macos');
      render(
        <Question primary={{ label: 'Сохранить' }}>
          <input aria-label="Имя" />
        </Question>,
      );
      expect(screen.getByLabelText('Имя')).toHaveFocus();
    });
  });

  describe('Enter', () => {
    it('runs the default button from the dialog and from a checkbox', async () => {
      const onClick = vi.fn();
      render(
        <Question primary={{ label: 'Закрыть', onClick }}>
          <Checkbox aria-label="Больше не спрашивать" />
        </Question>,
      );
      const user = userEvent.setup();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
      expect(onClick).toHaveBeenCalledTimes(1);
      screen.getByRole('checkbox').focus();
      await user.keyboard('{Enter}');
      expect(onClick).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('checkbox')).not.toBeChecked();
    });

    it('leaves a focused button alone: Enter on Cancel cancels', async () => {
      setOsForTesting('windows');
      const onClick = vi.fn();
      const onCancel = vi.fn();
      render(<Question primary={{ label: 'Да', onClick }} onCancel={onCancel} />);
      screen.getByRole('button', { name: 'Отмена' }).focus();
      await userEvent.setup().keyboard('{Enter}');
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onClick).not.toHaveBeenCalled();
    });

    it('never runs a destructive or disabled main button', () => {
      const onClick = vi.fn();
      const { unmount } = render(
        <Question primary={{ label: 'Выполнить', destructive: true, onClick }} />,
      );
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
      unmount();
      render(<Question primary={{ label: 'Включить', disabled: true, onClick }} />);
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
      expect(onClick).not.toHaveBeenCalled();
    });

    it('opting out of the default: no Enter, no initial focus', () => {
      setOsForTesting('macos');
      const onClick = vi.fn();
      render(<Question primary={{ label: 'Доверять', isDefault: false, onClick }} />);
      expect(screen.getByRole('dialog')).toHaveFocus();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  describe('in a form', () => {
    function Form({
      destructive = false,
      onSubmit,
    }: {
      destructive?: boolean;
      onSubmit: () => void;
    }) {
      const [name, setName] = useState('');
      return (
        <Dialog open title="Новый сервер" onClose={() => {}}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit();
            }}
          >
            <input aria-label="Имя" value={name} onChange={(e) => setName(e.target.value)} />
            <DialogActions
              primary={{ label: 'Создать', submit: true, destructive, disabled: !name }}
              cancel={() => {}}
            />
          </form>
        </Dialog>
      );
    }

    it('Enter in a field submits once, and not while the button is disabled', async () => {
      const onSubmit = vi.fn();
      render(<Form onSubmit={onSubmit} />);
      const user = userEvent.setup();
      await user.keyboard('{Enter}');
      expect(onSubmit).not.toHaveBeenCalled();
      await user.type(screen.getByLabelText('Имя'), 'web{Enter}');
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();
    });

    it("moves the form's answer row into the fixed footer, still submitting the form", async () => {
      const onSubmit = vi.fn();
      render(<Form onSubmit={onSubmit} />);
      const button = screen.getByRole('button', { name: 'Создать' });
      const footer = document.querySelector('[data-slot="dialog-footer"]')!;
      const body = document.querySelector('[data-slot="dialog-body"]')!;
      expect(footer).toContainElement(button);
      expect(body).not.toContainElement(button);
      const form = body.querySelector('form')!;
      expect(form.id).not.toBe('');
      expect(button).toHaveAttribute('form', form.id);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText('Имя'), 'web');
      await user.click(button);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('Enter does not submit when the main answer is destructive', async () => {
      const onSubmit = vi.fn();
      render(<Form destructive onSubmit={onSubmit} />);
      const user = userEvent.setup();
      await user.type(screen.getByLabelText('Имя'), 'web{Enter}');
      expect(onSubmit).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Создать' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
  });
});
