import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ScreenBoundary } from './screen-boundary';

function Broken(): never {
  throw new Error('boom in the screen');
}

describe('ScreenBoundary', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the error with «Reload the page» instead of a blank console', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ScreenBoundary>
        <Broken />
      </ScreenBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('This section did not open');
    expect(alert).toHaveTextContent('boom in the screen');
    expect(screen.getByRole('button', { name: 'Reload the page' })).toBeInTheDocument();
  });

  it('renders the screen when nothing fails', () => {
    render(
      <ScreenBoundary>
        <p>screen body</p>
      </ScreenBoundary>,
    );
    expect(screen.getByText('screen body')).toBeInTheDocument();
  });
});
