import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { forgetTabIntents, openServerSection, pendingIntent, useSectionIntent } from './navigate';

describe('server navigation intents', () => {
  it('leaves the intent for its section only, and consumes it once', () => {
    openServerSection('t1', { section: 'processes', pid: 42 });
    expect(pendingIntent('t1')).toEqual({ section: 'processes', pid: 42 });

    const other = renderHook(() => useSectionIntent('t1', 'services'));
    expect(other.result.current.intent).toBeNull();

    const own = renderHook(() => useSectionIntent('t1', 'processes'));
    expect(own.result.current.intent).toEqual({ section: 'processes', pid: 42 });
    act(() => own.result.current.consume());
    expect(pendingIntent('t1')).toBeNull();
  });

  it('a newer intent is not dropped by an older consume', () => {
    openServerSection('t2', { section: 'files', path: '/etc' });
    const first = renderHook(() => useSectionIntent('t2', 'files'));
    const consumeOld = first.result.current.consume;
    openServerSection('t2', { section: 'files', path: '/var/log' });
    act(() => consumeOld());
    expect(pendingIntent('t2')).toEqual({ section: 'files', path: '/var/log' });
    forgetTabIntents('t2');
    expect(pendingIntent('t2')).toBeNull();
  });
});
