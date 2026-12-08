import type { ProcessRow, ProcessTable, ServerCapabilities } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';

/**
 * Pure rules of the Process Manager (ТЗ §9): CPU % between two tables (as
 * top counts it: 100 % = one core), the tree (pstree) and the filters.
 */

export function processesUnavailable(caps: ServerCapabilities): MessageKey | null {
  // /proc gives everything on Linux; elsewhere ps must at least be there.
  if (caps.os === 'Linux' || caps.tools.includes('ps')) return null;
  return 'proc.reason.noPs';
}

/** CPU % of each PID since the previous table (same PID and start time). */
export function cpuPercents(prev: ProcessTable | null, cur: ProcessTable): Map<number, number> {
  const out = new Map<number, number>();
  if (!prev || !cur.hz) return out;
  const dt =
    prev.uptimeSecs != null && cur.uptimeSecs != null
      ? cur.uptimeSecs - prev.uptimeSecs
      : (cur.at - prev.at) / 1000;
  if (!(dt > 0)) return out;
  const before = new Map(prev.processes.map((p) => [p.pid, p]));
  for (const p of cur.processes) {
    const a = before.get(p.pid);
    // A reused PID is another process: no rate for it yet.
    if (!a || a.startedAt !== p.startedAt || a.cpuTicks == null || p.cpuTicks == null) continue;
    const ticks = p.cpuTicks - a.cpuTicks;
    if (ticks < 0) continue;
    out.set(p.pid, (ticks / cur.hz / dt) * 100);
  }
  return out;
}

export interface ProcFilter {
  query: string;
  /** Only this user's processes; '' — everyone's. */
  user: string;
  kernel: boolean;
}

export function filterRows(rows: readonly ProcessRow[], f: ProcFilter): ProcessRow[] {
  const q = f.query.trim().toLowerCase();
  return rows.filter((p) => {
    if (!f.kernel && p.kernel) return false;
    if (f.user && p.user !== f.user) return false;
    if (!q) return true;
    return (
      String(p.pid) === q ||
      p.name.toLowerCase().includes(q) ||
      p.command.toLowerCase().includes(q) ||
      p.user.toLowerCase().includes(q)
    );
  });
}

export interface TreeRow {
  row: ProcessRow;
  depth: number;
}

/**
 * The rows as a tree (pstree): children under their parent, siblings by
 * PID. A row whose parent is filtered out (or unknown) is a root, so a
 * search still shows every match.
 */
export function toTree(rows: readonly ProcessRow[]): TreeRow[] {
  const byPid = new Set(rows.map((r) => r.pid));
  const children = new Map<number, ProcessRow[]>();
  const roots: ProcessRow[] = [];
  for (const r of rows) {
    if (r.ppid !== r.pid && byPid.has(r.ppid)) {
      const list = children.get(r.ppid) ?? [];
      list.push(r);
      children.set(r.ppid, list);
    } else {
      roots.push(r);
    }
  }
  const out: TreeRow[] = [];
  const seen = new Set<number>();
  const walk = (r: ProcessRow, depth: number) => {
    if (seen.has(r.pid)) return;
    seen.add(r.pid);
    out.push({ row: r, depth });
    for (const c of (children.get(r.pid) ?? []).sort((a, b) => a.pid - b.pid)) walk(c, depth + 1);
  };
  for (const r of roots.sort((a, b) => a.pid - b.pid)) walk(r, 0);
  // Cycles (never in a sane table) still get listed.
  for (const r of rows) if (!seen.has(r.pid)) out.push({ row: r, depth: 0 });
  return out;
}

/** What the state letter means (ps(1) «PROCESS STATE CODES»). */
export const STATE_KEYS: Record<string, MessageKey> = {
  R: 'proc.state.R',
  S: 'proc.state.S',
  D: 'proc.state.D',
  Z: 'proc.state.Z',
  T: 'proc.state.T',
  t: 'proc.state.T',
  I: 'proc.state.I',
  X: 'proc.state.Z',
};

/** Users in the table, the most common first (for the user filter). */
export function usersOf(rows: readonly ProcessRow[]): string[] {
  const n = new Map<string, number>();
  for (const r of rows) n.set(r.user, (n.get(r.user) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u]) => u);
}
