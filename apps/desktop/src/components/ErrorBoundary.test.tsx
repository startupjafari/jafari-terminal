import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

const report = vi.hoisted(() => vi.fn());
vi.mock('../boot', () => ({ reportToCore: report }));

import { ErrorBoundary } from './ErrorBoundary';

const flag = globalThis as { __appBroken?: boolean };

function Flaky() {
  const [broken] = useState(() => flag.__appBroken ?? true);
  if (broken) throw new Error('kaboom');
  return <p>app works</p>;
}

describe('ErrorBoundary', () => {
  it('shows the kit ErrorState with the message, a retry and a reload, and logs the crash', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    flag.__appBroken = true;
    render(
      <ErrorBoundary>
        <Flaky />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Интерфейс столкнулся с ошибкой');
    expect(alert).toHaveTextContent('kaboom');
    // The stack is behind a native <details>, collapsed.
    expect(alert.querySelector('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Перезагрузить интерфейс' })).toBeInTheDocument();
    expect(report).toHaveBeenCalledWith('error', expect.stringContaining('kaboom'));

    flag.__appBroken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Попробовать снова' }));
    expect(screen.getByText('app works')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
