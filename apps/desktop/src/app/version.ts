import { useEffect, useState } from 'react';

import { api } from '../ipc/api';

/** The app's version, asked once per run (the sidebar footer, the Settings sidebar). */
let knownVersion: string | null = null;

export function useAppVersion(): string | null {
  const [version, setVersion] = useState(knownVersion);
  useEffect(() => {
    if (knownVersion) return;
    let live = true;
    api.appInfo().then(
      (info) => {
        if (typeof info?.version !== 'string') return;
        knownVersion = info.version;
        if (live) setVersion(info.version);
      },
      () => {
        // No version line then; About has the details.
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return version;
}
