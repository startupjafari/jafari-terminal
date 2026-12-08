import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { t } from '../../shared/i18n';
import { fakeCapabilities, fakeMetrics } from '../../test/fakeCore';
import { useMetrics } from '../metrics/store';
import { usePageActivity } from './perf/activity';
import { useMonitor } from './monitor';
import { OverviewLive, specOf, whyMissing } from './OverviewLive';

const inventory = {
  at: fakeMetrics(1).at,
  mounts: [
    {
      source: '/dev/sda1',
      mount: '/',
      size: 100 * 1024 ** 3,
      used: 95 * 1024 ** 3,
      avail: 5 * 1024 ** 3,
      pct: 95,
    },
  ],
  users: [{ name: 'deploy', tty: 'pts/0', since: '10:00' }],
  services: { running: 40, total: 42, failed: 1, failedUnits: ['nginx.service'] },
  containers: null,
};

beforeEach(() => {
  usePageActivity.setState({ hidden: false, minimized: false });
  useMonitor.setState({ bySession: {} });
  useMetrics.setState({ bySession: {}, target: null });
});

afterEach(() => {
  clearMocks();
});

describe('Overview (ТЗ §11)', () => {
  it('shows «—» with the reason, never 0, and real values once measured', async () => {
    // One status-bar sample before: the charts start from it.
    useMetrics.setState({
      bySession: {
        s1: {
          samples: [
            {
              at: fakeMetrics(1).at - 5000,
              cpu: 10,
              mem: 30,
              memUsed: null,
              memTotal: null,
              disk: null,
              diskUsed: null,
              diskSize: null,
              load1: 0.5,
              load5: 0.4,
              load15: 0.3,
              rx: 100,
              tx: 10,
              uptime: null,
            },
          ],
          raw: null,
          info: null,
          rttMs: null,
          failed: false,
          checkedAt: 1,
          top: null,
        },
      },
    });
    mockIPC((cmd) => {
      if (cmd === 'server_metrics') return fakeMetrics(1);
      if (cmd === 'server_inventory') return inventory;
      if (cmd === 'plugin:window|is_minimized') return false;
      return null;
    });
    const { unmount } = render(<OverviewLive sessionId="s1" caps={fakeCapabilities()} />);
    const kpis = screen.getByRole('group', { name: t('ui3.monitoring.kpis') });
    const card = (name: RegExp) => within(kpis).getByRole('button', { name });
    // Before any answer: «—» and why.
    expect(card(/^CPU/)).toHaveTextContent('—');
    expect(card(/^CPU/)).toHaveTextContent(t('ui3.monitoring.why.waiting'));
    expect(card(/^CPU/)).not.toHaveTextContent(/\b0\s*%/);

    // First answer: levels known, rates need a second sample.
    await waitFor(() => expect(card(/^Память/)).toHaveTextContent('38'));
    expect(card(/^CPU/)).toHaveTextContent(t('ui3.monitoring.why.rate'));
    expect(card(/^Swap/)).toHaveTextContent('0');
    expect(within(kpis).getByText('187')).toBeInTheDocument();

    // File systems: a meter per mount, critical at 95 %.
    const fs = await screen.findByRole('meter', { name: '/' });
    expect(fs).toHaveAttribute('aria-valuenow', '95');
    expect(fs.closest('[data-level]')).toHaveAttribute('data-level', 'critical');
    // A failed unit is named, with a status mark.
    expect(screen.getByText('nginx.service')).toBeInTheDocument();

    // A chart from the keyboard: ← shows the tooltip of the newest sample.
    const chart = screen.getAllByRole('img', { name: /^CPU/ })[0]!;
    act(() => chart.focus());
    fireEvent.keyDown(chart, { key: 'End' });
    expect(chart).toHaveTextContent(t('ui3.monitoring.chart.noValue'));
    fireEvent.keyDown(chart, { key: 'ArrowLeft' });
    expect(chart).toHaveTextContent('10%');
    fireEvent.keyDown(chart, { key: 'Escape' });
    expect(chart).not.toHaveTextContent('10%');
    unmount();
  });

  it('gives every chart a legend with current, min and max', async () => {
    mockIPC(() => {
      throw { code: 'remote.timeout', message: 'slow' };
    });
    render(<OverviewLive sessionId="s2" caps={fakeCapabilities()} />);
    const legends = screen.getAllByRole('list', { name: /^Легенда/ });
    expect(legends).toHaveLength(5);
    for (const l of legends) {
      expect(l).toHaveTextContent(t('ui3.monitoring.chart.now'));
      expect(l).toHaveTextContent(t('ui3.monitoring.chart.min'));
      expect(l).toHaveTextContent(t('ui3.monitoring.chart.max'));
    }
  });
});

describe('Overview helpers', () => {
  it('load is judged against the CPU count; 1, 5 and 15 minutes', () => {
    const pts = [{ at: 1, load1: 3, load5: 2, load15: 1 }] as never;
    const s = specOf('load', pts, 4);
    expect(s.series.map((x) => x.label)).toEqual(['1 мин', '5 мин', '15 мин']);
    expect(s.max).toBe(4);
    expect(s.thresholds).toEqual([2.8, 3.6]);
  });

  it('says why a value is missing', () => {
    const base = { points: [], inventory: null, inventoryError: null };
    expect(whyMissing({ ...base, last: null, error: null }, 'rate')).toBe(
      t('ui3.monitoring.why.waiting'),
    );
    expect(whyMissing({ ...base, last: null, error: 'x' }, 'rate')).toBe(
      t('ui3.monitoring.why.failed'),
    );
    expect(whyMissing({ ...base, last: fakeMetrics(1), error: null }, 'rate')).toBe(
      t('ui3.monitoring.why.rate'),
    );
    expect(whyMissing({ ...base, last: fakeMetrics(1), error: null }, 'rate', false)).toBe(
      t('ui3.monitoring.why.absent'),
    );
  });
});
