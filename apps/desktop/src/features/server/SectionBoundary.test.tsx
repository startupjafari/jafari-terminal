import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../boot', () => ({ reportToCore: vi.fn() }));

import { SectionBoundary } from './SectionBoundary';

function Flaky() {
  const [broken] = useState(() => (globalThis as { __broken?: boolean }).__broken ?? true);
  if (broken) throw new Error('boom');
  return <p>section works</p>;
}

describe('SectionBoundary', () => {
  it('keeps a crash inside the section and lets it be reopened', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (globalThis as { __broken?: boolean }).__broken = true;
    render(
      <div>
        <p>terminal</p>
        <SectionBoundary name="Git">
          <Flaky />
        </SectionBoundary>
      </div>,
    );
    expect(screen.getByText('terminal')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Раздел «Git» столкнулся с ошибкой');
    (globalThis as { __broken?: boolean }).__broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Открыть раздел заново' }));
    expect(screen.getByText('section works')).toBeInTheDocument();
  });
});
