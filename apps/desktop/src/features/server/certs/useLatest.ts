import { useCallback, useEffect, useMemo, useRef } from 'react';

/**
 * Guards async results against a newer request (or an unmount): `begin()`
 * before a call, `isCurrent(id)` before using its answer.
 */
export function useLatest() {
  const n = useRef(0);
  useEffect(
    () => () => {
      n.current += 1;
    },
    [],
  );
  const begin = useCallback(() => ++n.current, []);
  const isCurrent = useCallback((id: number) => id === n.current, []);
  return useMemo(() => ({ begin, isCurrent }), [begin, isCurrent]);
}
