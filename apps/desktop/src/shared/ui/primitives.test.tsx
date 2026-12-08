import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ErrorState } from './error-state';
import { IconButton } from './icon-button';
import { MetricCard } from './metric-card';
import { SearchInput } from './search-input';
import { clampSize, SplitPane } from './split-pane';
import { StatusIndicator } from './status-indicator';
import { fitActions, Toolbar, ToolbarActions } from './toolbar';
import { formatPercent, UsageBar, usageLevel } from './usage-bar';

describe('IconButton', () => {
  it('is named by its label and opens a tooltip on focus', async () => {
    render(<IconButton label="Обновить" icon={<svg />} onClick={() => {}} />);
    const btn = screen.getByRole('button', { name: 'Обновить' });
    act(() => btn.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Обновить');
  });

  it('aria-pressed tints a toggle', () => {
    render(<IconButton label="Перенос" icon={<svg />} aria-pressed />);
    expect(screen.getByRole('button', { name: 'Перенос' })).toHaveClass('bg-selection');
  });
});

describe('SearchInput', () => {
  function Harness({ onEscape }: { onEscape?: () => void }) {
    const [q, setQ] = useState('');
    return <SearchInput value={q} onValueChange={setQ} onEscape={onEscape} shortcut="Ctrl+F" />;
  }

  it('clear button and Esc clear the text; Esc on empty calls onEscape', () => {
    const onEscape = vi.fn();
    render(<Harness onEscape={onEscape} />);
    const box = screen.getByRole('searchbox', { name: 'Поиск' });
    expect(screen.getByText('Ctrl+F')).toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'nginx' } });
    expect(screen.queryByText('Ctrl+F')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Очистить поиск' }));
    expect(box).toHaveValue('');
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: 'redis' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveValue('');
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

describe('UsageBar / ProgressBar', () => {
  it('levels by thresholds; unknown is not zero', () => {
    expect(usageLevel(0.5)).toBe('ok');
    expect(usageLevel(0.7)).toBe('warning');
    expect(usageLevel(0.95)).toBe('critical');
    expect(usageLevel(0.5, [0.4, 0.8])).toBe('warning');
    expect(usageLevel(null)).toBe('unknown');
    expect(usageLevel(Number.NaN)).toBe('unknown');
    expect(formatPercent(0.423)).toBe('42 %');
    expect(formatPercent(undefined)).toBe('—');
  });

  it('unknown value: «—», no aria-valuenow, «нет данных» for screen readers', () => {
    const { container } = render(<UsageBar label="Диск /" value={null} showValue />);
    const meter = screen.getByRole('meter', { name: 'Диск /' });
    expect(meter).not.toHaveAttribute('aria-valuenow');
    expect(meter).toHaveAttribute('aria-valuetext', 'нет данных');
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(container.querySelector('[data-level]')).toHaveAttribute('data-level', 'unknown');
  });

  it('a known value fills and reports the level', () => {
    const { container } = render(<UsageBar label="Память" value={0.92} showValue />);
    expect(screen.getByRole('meter', { name: 'Память' })).toHaveAttribute('aria-valuenow', '92');
    expect(screen.getByText('92 %')).toBeInTheDocument();
    expect(container.querySelector('[data-level]')).toHaveAttribute('data-level', 'critical');
  });
});

describe('MetricCard / StatusIndicator / ErrorState', () => {
  it('a missing metric shows «—» and no unit', () => {
    render(<MetricCard label="CPU" value={null} unit="%" />);
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.queryByText('%')).toBeNull();
  });

  it('a metric of 0 is shown as 0', () => {
    render(<MetricCard label="Ошибки" value={0} />);
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('a status without a label is named by its state', () => {
    render(<StatusIndicator status="error" />);
    expect(screen.getByRole('img', { name: 'Ошибка' })).toHaveAttribute('data-status', 'error');
  });

  it('error state: message, details, retry', () => {
    const retry = vi.fn();
    render(<ErrorState message="Docker не отвечает" details="exit 125" onRetry={retry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Docker не отвечает');
    expect(screen.getByText('Технические подробности')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalled();
  });
});

describe('SplitPane', () => {
  beforeEach(() => localStorage.clear());

  it('clamps and snaps sizes', () => {
    expect(clampSize(201, 120, 400)).toBe(200);
    expect(clampSize(50, 120, 400)).toBe(120);
    expect(clampSize(900, 120, 400)).toBe(400);
    expect(clampSize(300, 120, 100)).toBe(120);
  });

  it('resizes with the keyboard, remembers under its id, resets on double-click', () => {
    const onSize = vi.fn();
    const { unmount } = render(
      <SplitPane direction="horizontal" id="t" defaultSize={240} onSizeChange={onSize}>
        <div>left</div>
        <div>right</div>
      </SplitPane>,
    );
    const sep = screen.getByRole('separator');
    expect(sep).toHaveAttribute('aria-orientation', 'vertical');
    expect(sep).toHaveAttribute('aria-valuenow', '240');
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(sep).toHaveAttribute('aria-valuenow', '256');
    fireEvent.keyDown(sep, { key: 'ArrowLeft', shiftKey: true });
    expect(sep).toHaveAttribute('aria-valuenow', '192');
    fireEvent.keyDown(sep, { key: 'Home' });
    expect(sep).toHaveAttribute('aria-valuenow', '120');
    expect(onSize).toHaveBeenLastCalledWith(120);
    expect(localStorage.getItem('jafari-terminal.split.t')).toBe('120');
    unmount();

    render(
      <SplitPane direction="horizontal" id="t" defaultSize={240}>
        <div>left</div>
        <div>right</div>
      </SplitPane>,
    );
    const again = screen.getByRole('separator');
    expect(again).toHaveAttribute('aria-valuenow', '120');
    fireEvent.doubleClick(again);
    expect(again).toHaveAttribute('aria-valuenow', '240');
    expect(localStorage.getItem('jafari-terminal.split.t')).toBeNull();
  });

  it('drags; a second-pane primary grows the other way', () => {
    render(
      <SplitPane direction="vertical" defaultSize={200} primary="second">
        <div>top</div>
        <div>bottom</div>
      </SplitPane>,
    );
    const sep = screen.getByRole('separator');
    expect(sep).toHaveAttribute('aria-orientation', 'horizontal');
    fireEvent.pointerDown(sep, { button: 0, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(sep, { clientY: 460, pointerId: 1 });
    fireEvent.pointerUp(sep, { clientY: 460, pointerId: 1 });
    expect(sep).toHaveAttribute('aria-valuenow', '240');
  });
});

describe('Toolbar', () => {
  it('fitActions: all fit, or as many as leave room for «…»', () => {
    expect(fitActions([100, 100, 100], 400, 24, 4)).toBe(3);
    expect(fitActions([100, 100, 100], 250, 24, 4)).toBe(2);
    expect(fitActions([100, 100, 100], 120, 24, 4)).toBe(0);
    expect(fitActions([100, 100, 100], 120, 24, 4, [true])).toBe(1);
    expect(fitActions([100, 100], 0, 24, 4)).toBe(2);
  });

  describe('overflow', () => {
    const sizes = new Map<string, number>();
    let restore: Array<() => void> = [];
    beforeEach(() => {
      const define = (prop: 'offsetWidth' | 'clientWidth', fn: (el: HTMLElement) => number) => {
        const before = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
        Object.defineProperty(HTMLElement.prototype, prop, {
          configurable: true,
          get(this: HTMLElement) {
            return fn(this);
          },
        });
        restore.push(() => {
          if (before) Object.defineProperty(HTMLElement.prototype, prop, before);
        });
      };
      define('offsetWidth', (el) =>
        el.hasAttribute('data-toolbar-item') ? 100 : el.hasAttribute('data-toolbar-more') ? 24 : 0,
      );
      define('clientWidth', (el) =>
        el.hasAttribute('data-toolbar-actions') ? (sizes.get('room') ?? 0) : 0,
      );
    });
    afterEach(() => {
      restore.forEach((r) => r());
      restore = [];
    });

    it('folds what does not fit into «…» and runs it from the menu', async () => {
      sizes.set('room', 250);
      const run = vi.fn();
      const actions = ['Старт', 'Стоп', 'Рестарт', 'Удалить'].map((label) => ({
        id: label,
        label,
        onSelect: () => run(label),
      }));
      render(
        <Toolbar label="Контейнеры">
          <ToolbarActions actions={actions} />
        </Toolbar>,
      );
      expect(screen.getByRole('toolbar', { name: 'Контейнеры' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Старт' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Стоп' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Рестарт' })).toBeNull();
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Ещё действия' }), { button: 0 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Удалить' }));
      expect(run).toHaveBeenCalledWith('Удалить');
    });

    it('←/→ move between the toolbar buttons', () => {
      sizes.set('room', 1000);
      render(
        <Toolbar label="Панель">
          <ToolbarActions
            actions={[
              { id: 'a', label: 'A', onSelect: () => {} },
              { id: 'b', label: 'B', onSelect: () => {} },
            ]}
          />
        </Toolbar>,
      );
      const a = screen.getByRole('button', { name: 'A' });
      act(() => a.focus());
      fireEvent.keyDown(a, { key: 'ArrowRight' });
      expect(screen.getByRole('button', { name: 'B' })).toHaveFocus();
      fireEvent.keyDown(screen.getByRole('button', { name: 'B' }), { key: 'Home' });
      expect(a).toHaveFocus();
    });
  });
});
