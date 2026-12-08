import { useMemo } from 'react';

import { useSettings } from '../../stores/settings';
import { thresholdsOf, type Thresholds } from './thresholds';

/** The status bar's load thresholds now; re-renders when the setting changes. */
export function useThresholds(): Thresholds {
  // The stored map keeps its identity between saves: select it, derive once.
  const stored = useSettings((s) => s.settings?.monitoring?.thresholds);
  return useMemo(() => thresholdsOf(stored), [stored]);
}
