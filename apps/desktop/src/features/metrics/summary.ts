import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SessionInfo, SshProfile, TunnelStatus } from '@jafari-terminal/shared-types';

import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { useTunnels } from '../../stores/tunnels';

export { plural } from './format';

/**
 * The fleet at a glance — one definition for the Домой KPI cards and the
 * status bar's tunnel count:
 * - servers: saved servers (profiles);
 * - online: saved servers with a connected SSH session now (a session whose
 *   profile was deleted meanwhile is not a server any more);
 * - sessions: connected sessions, `ssh` + `local` (local shells);
 * - tunnels: running tunnels, of `tunnelsTotal` saved.
 */
export interface FleetSummary {
  servers: number;
  online: number;
  sessions: number;
  ssh: number;
  local: number;
  tunnels: number;
  tunnelsTotal: number;
}

type SessionLike = Pick<SessionInfo, 'state' | 'kind'>;

/** Profile ids with a connected SSH session in `sessions`. */
export function onlineProfileIds(sessions: Record<string, SessionLike>): string[] {
  const ids = new Set<string>();
  for (const s of Object.values(sessions)) {
    if (s.state === 'connected' && s.kind.type === 'ssh') ids.add(s.kind.profileId);
  }
  return [...ids].sort();
}

export function fleetSummary(
  profiles: readonly Pick<SshProfile, 'id'>[],
  sessions: Record<string, SessionLike>,
  tunnelsTotal: number,
  statuses: Record<string, Pick<TunnelStatus, 'state'>>,
): FleetSummary {
  const saved = new Set(profiles.map((p) => p.id));
  let ssh = 0;
  let local = 0;
  for (const s of Object.values(sessions)) {
    if (s.state !== 'connected') continue;
    if (s.kind.type === 'ssh') ssh += 1;
    else local += 1;
  }
  return {
    servers: profiles.length,
    online: onlineProfileIds(sessions).filter((id) => saved.has(id)).length,
    sessions: ssh + local,
    ssh,
    local,
    tunnels: Object.values(statuses).filter((x) => x.state === 'running').length,
    tunnelsTotal,
  };
}

/** Profile ids with a connected SSH session now. */
export function useOnlineProfiles(): Set<string> {
  const ids = useSessions(useShallow((s) => onlineProfileIds(s.sessions)));
  return useMemo(() => new Set(ids), [ids]);
}

export function useFleetSummary(): FleetSummary {
  const profiles = useProfiles((s) => s.profiles);
  const sessions = useSessions((s) => s.sessions);
  const tunnelsTotal = useTunnels((s) => s.tunnels.length);
  const statuses = useTunnels((s) => s.statuses);
  return useMemo(
    () => fleetSummary(profiles, sessions, tunnelsTotal, statuses),
    [profiles, sessions, tunnelsTotal, statuses],
  );
}

/**
 * The current time, ticking every `ms` while the window is visible: ages
 * («обновлено 12 с назад») and the stale marker stay true on an open page.
 */
export function useNow(ms = 5_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Date.now());
    const start = () => {
      if (timer === undefined && !document.hidden) timer = setInterval(tick, ms);
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearInterval(timer);
        timer = undefined;
      } else {
        tick();
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ms]);
  return now;
}
