import { beforeEach, describe, expect, it } from 'vitest';
import type { OperationInfo } from '@jafari-terminal/shared-types';

import { activeCount, activeOn, forSession, useOperations } from './operations';

const op = (id: string, over: Partial<OperationInfo> = {}): OperationInfo => ({
  id,
  sessionId: 's1',
  command: 'system.capabilities',
  label: 'Определение',
  state: 'running',
  background: true,
  startedAt: 1,
  finishedAt: null,
  error: null,
  ...over,
});

describe('operations store', () => {
  beforeEach(() => useOperations.setState({ byId: {} }));

  it('follows events and counts what runs, per server and in all', () => {
    const { apply } = useOperations.getState();
    apply(op('a'));
    apply(op('b', { sessionId: 's2', state: 'queued' }));
    apply(op('c', { state: 'succeeded', finishedAt: 5 }));
    const byId = useOperations.getState().byId;
    expect(activeOn(byId, ['s1'])).toBe(1);
    expect(activeOn(byId, ['s1', 's2'])).toBe(2);
    expect(activeOn(byId, [])).toBe(0);
    expect(activeCount(byId)).toBe(2);
    apply(op('a', { state: 'cancelled', finishedAt: 6 }));
    expect(activeCount(useOperations.getState().byId)).toBe(1);
    expect(forSession(useOperations.getState().byId, 's1').map((o) => o.state)).toEqual([
      'cancelled',
      'succeeded',
    ]);
  });

  it('keeps a bounded history of finished operations', () => {
    const { apply } = useOperations.getState();
    for (let i = 0; i < 80; i++) apply(op(`f${i}`, { state: 'succeeded', finishedAt: i }));
    apply(op('live'));
    const byId = useOperations.getState().byId;
    expect(Object.keys(byId)).toHaveLength(51);
    expect(byId.live).toBeDefined();
    // The newest finished ones stay.
    expect(byId.f79).toBeDefined();
    expect(byId.f0).toBeUndefined();
  });
});
