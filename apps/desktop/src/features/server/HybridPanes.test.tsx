import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import type { TerminalTab } from '../workspace/layout';
import { HybridColumn } from './HybridPanes';
import { HYBRID_DEFAULT_WIDTH, useHybridFolded } from './hybrid';

const tab: TerminalTab = {
  id: 't1',
  kind: 'terminal',
  title: null,
  color: null,
  pinned: false,
  root: { type: 'leaf', paneId: 'p1' },
  activePane: 'p1',
  server: { mode: 'hybrid', section: 'overview', sideWidth: 480 },
} as TerminalTab;

describe('hybrid column', () => {
  beforeEach(() => {
    localStorage.clear();
    useHybridFolded.setState({ folded: {} });
  });

  it('folds to a strip and back; the section is not mounted while folded', () => {
    render(
      <HybridColumn tab={tab} sessionId="s1">
        <p>module</p>
      </HybridColumn>,
    );
    expect(screen.getByText('module')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть колонку «Обзор»' }));
    expect(screen.queryByText('module')).toBeNull();
    expect(JSON.parse(localStorage.getItem('jafari-terminal.server.hybridFolded')!)).toEqual({
      t1: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть колонку «Обзор»' }));
    expect(screen.getByText('module')).toBeInTheDocument();
  });

  it('the divider has the splitter keys: Shift steps further, Enter resets', () => {
    render(
      <HybridColumn tab={tab} sessionId="s1">
        <p>module</p>
      </HybridColumn>,
    );
    const sep = screen.getByRole('separator', { name: 'Ширина боковой колонки' });
    expect(sep).toHaveAttribute('aria-valuenow', '480');
    // The width is the tab's own (the layout store); the last one used is kept too.
    fireEvent.keyDown(sep, { key: 'ArrowLeft', shiftKey: true });
    expect(localStorage.getItem('jafari-terminal.server.hybridWidth')).toBe('576');
    fireEvent.keyDown(sep, { key: 'Enter' });
    expect(localStorage.getItem('jafari-terminal.server.hybridWidth')).toBe(
      String(HYBRID_DEFAULT_WIDTH),
    );
  });
});
