import { lazy, Suspense } from 'react';

import { useLocation } from '../app/router';
import { LoadingState } from '../ui/loading-state';
import { SessionList } from './sessions';

/**
 * xterm.js lives in the player's own chunk: neither the entry bundle nor the
 * recordings list pays for it until a recording is opened.
 */
const RecordingPlayerScreen = lazy(() =>
  import('./player').then((m) => ({ default: m.RecordingPlayerScreen })),
);

/** Recordings (`/recordings`): the list, or the player with `?id=`. */
export function RecordingsScreen() {
  const id = useLocation().search.get('id');
  if (!id) return <SessionList mode="recordings" />;
  return (
    <Suspense fallback={<LoadingState variant="block" />}>
      <RecordingPlayerScreen key={id} id={id} />
    </Suspense>
  );
}
