import type { ServerCapabilities, ServiceList, ServiceUnit } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';

/**
 * Pure rules of the Service Manager (ТЗ §8): which manager a server has
 * (the same choice as `ServiceManager::of` in Rust), problem detection,
 * filters and the CPU rate between two lists.
 */

/** Why the Services section cannot open, or null (mirrors `ServiceManager::of`). */
export function servicesUnavailable(caps: ServerCapabilities): MessageKey | null {
  const has = (t: string) => caps.tools.includes(t);
  if (caps.init === 'systemd') return has('systemctl') ? null : 'svc.reason.noSystemctl';
  if (has('rc-service') || has('service')) return null;
  if (caps.init === 'openrc' || caps.init === 'sysvinit') return null;
  return 'svc.reason.noManager';
}

export type ServiceFilter = 'all' | 'running' | 'stopped' | 'problems';

/**
 * A unit with trouble: failed, or a not-found unit something still wants,
 * or one restarting over and over (ТЗ §8 «службы с ошибками и проблемами
 * запуска»).
 */
export function hasProblem(u: ServiceUnit): boolean {
  if (u.activeState === 'failed') return true;
  if (u.subState === 'auto-restart') return true;
  if ((u.restarts ?? 0) >= 3 && u.activeState !== 'active') return true;
  return false;
}

export function matches(u: ServiceUnit, filter: ServiceFilter, query: string): boolean {
  switch (filter) {
    case 'running':
      if (u.activeState !== 'active' && u.activeState !== 'reloading') return false;
      break;
    case 'stopped':
      if (u.activeState !== 'inactive') return false;
      break;
    case 'problems':
      if (!hasProblem(u)) return false;
      break;
    case 'all':
      break;
  }
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return u.name.toLowerCase().includes(q) || u.description.toLowerCase().includes(q);
}

/** CPU % of each unit between two lists (systemd's cumulative CPUUsageNSec). */
export function cpuRates(prev: ServiceList | null, cur: ServiceList): Map<string, number> {
  const out = new Map<string, number>();
  if (!prev) return out;
  const dtSecs =
    prev.uptimeSecs != null && cur.uptimeSecs != null
      ? cur.uptimeSecs - prev.uptimeSecs
      : (cur.at - prev.at) / 1000;
  if (!(dtSecs > 0)) return out;
  const before = new Map(prev.units.map((u) => [u.name, u.cpuNsec]));
  for (const u of cur.units) {
    const a = before.get(u.name);
    if (a == null || u.cpuNsec == null || u.cpuNsec < a) continue;
    out.set(u.name, ((u.cpuNsec - a) / 1e9 / dtSecs) * 100);
  }
  return out;
}

/** Tone of a state badge. */
export function stateTone(u: ServiceUnit): 'ok' | 'warn' | 'crit' | 'none' {
  if (u.activeState === 'failed') return 'crit';
  if (u.activeState === 'active') return 'ok';
  if (['activating', 'deactivating', 'reloading'].includes(u.activeState)) return 'warn';
  return 'none';
}

/** Whether the unit file state allows enable/disable to mean anything. */
export function canToggleBoot(u: ServiceUnit): boolean {
  return !['static', 'masked', 'masked-runtime', 'generated', 'transient', 'alias'].includes(
    u.unitFileState,
  );
}

export function isEnabled(u: ServiceUnit): boolean {
  // systemd: enabled/enabled-runtime; OpenRC: the runlevel names.
  return (
    u.unitFileState.startsWith('enabled') ||
    (u.unitFileState !== '' &&
      !['disabled', 'static', 'masked', 'indirect', 'generated', 'transient', 'alias'].some((s) =>
        u.unitFileState.startsWith(s),
      ))
  );
}
