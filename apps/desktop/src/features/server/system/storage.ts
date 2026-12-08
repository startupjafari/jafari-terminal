import type {
  ServerCapabilities,
  StorageBlockDevice,
  StorageOverview,
} from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';

/**
 * Pure rules of the Storage Manager (ТЗ §13): I/O rates between two polls,
 * the device tree, the treemap and pie layouts, and the removal guard the
 * core enforces too (`storage::is_protected`).
 */

export function storageUnavailable(caps: ServerCapabilities): MessageKey | null {
  if (caps.os === 'Linux' || caps.tools.includes('df')) return null;
  return 'stor.reason.noDf';
}

export interface IoRate {
  name: string;
  read: number;
  write: number;
  /** Share of the interval the device was busy, %. */
  busy: number;
}

export function ioRates(prev: StorageOverview | null, cur: StorageOverview): IoRate[] {
  if (!prev) return [];
  const dt =
    prev.uptimeSecs != null && cur.uptimeSecs != null
      ? cur.uptimeSecs - prev.uptimeSecs
      : (cur.at - prev.at) / 1000;
  if (!(dt > 0)) return [];
  const before = new Map(prev.io.map((d) => [d.name, d]));
  const out: IoRate[] = [];
  for (const d of cur.io) {
    const a = before.get(d.name);
    if (!a) continue;
    const r = d.readBytes - a.readBytes;
    const w = d.writtenBytes - a.writtenBytes;
    const b = d.busyMs - a.busyMs;
    if (r < 0 || w < 0 || b < 0) continue;
    out.push({
      name: d.name,
      read: r / dt,
      write: w / dt,
      busy: Math.min(100, (b / 1000 / dt) * 100),
    });
  }
  return out;
}

export interface DeviceNode {
  dev: StorageBlockDevice;
  depth: number;
  /** The disk (or loop, zram …) at the top of this device's branch. */
  root: StorageBlockDevice;
}

/**
 * What a block device is, from evidence only (lsblk's TYPE, the kernel's name, the
 * model string) — never guessed from size or `ROTA`:
 * - `disk` — a physical whole disk; `virtualDisk` — a whole disk a hypervisor or the
 *   network gives (virtio `vd*`, Xen `xvd*`, `nbd*`, `rbd*`, a QEMU/VMware/VirtualBox/
 *   Hyper-V model);
 * - `partition`, `lvm` (logical volume), `crypt` (LUKS / dm-crypt), `raid` (md), `mapper`
 *   (other device-mapper targets: multipath, dm);
 * - `loop`, `zram`, `ram` — auxiliary devices (snap images, compressed swap, RAM disks);
 *   `rom` — an optical drive; `other` — anything else.
 */
export type DeviceClass =
  | 'disk'
  | 'virtualDisk'
  | 'partition'
  | 'lvm'
  | 'crypt'
  | 'raid'
  | 'mapper'
  | 'loop'
  | 'zram'
  | 'ram'
  | 'rom'
  | 'other';

const VIRTUAL_NAME = /^(vd[a-z]+|xvd[a-z]+|nbd\d+|rbd\d+)$/;
const VIRTUAL_MODEL = /\b(qemu|vbox|virtualbox|vmware|virtual|hyper-v|xen)\b/i;

export function deviceClass(d: StorageBlockDevice): DeviceClass {
  const kind = d.kind.trim().toLowerCase();
  const name = d.name;
  // By name first: zram and RAM disks call themselves `disk` in lsblk.
  if (kind === 'loop' || /^loop\d+/.test(name)) return 'loop';
  if (/^zram\d+$/.test(name)) return 'zram';
  if (/^ram\d+$/.test(name)) return 'ram';
  if (kind === 'rom') return 'rom';
  if (kind === 'part') return 'partition';
  if (kind === 'lvm') return 'lvm';
  if (kind === 'crypt') return 'crypt';
  if (kind === 'md' || kind.startsWith('raid')) return 'raid';
  if (kind === 'dm' || kind === 'mpath' || kind === 'multipath') return 'mapper';
  if (kind === 'disk') {
    return VIRTUAL_NAME.test(name) || (d.model != null && VIRTUAL_MODEL.test(d.model))
      ? 'virtualDisk'
      : 'disk';
  }
  return 'other';
}

/**
 * HDD or SSD — only for a physical whole disk whose `ROTA` the kernel reported; a loop,
 * zram, virtual disk or partition gets null (their `ROTA` says nothing about media).
 */
export function diskMedia(d: StorageBlockDevice): 'hdd' | 'ssd' | null {
  if (deviceClass(d) !== 'disk' || d.rotational === null) return null;
  return d.rotational ? 'hdd' : 'ssd';
}

/** Auxiliary devices hidden by default: loop (snap images), zram, RAM disks. */
export function isAuxDevice(d: StorageBlockDevice): boolean {
  const c = deviceClass(d);
  return (
    c === 'loop' ||
    c === 'zram' ||
    c === 'ram' ||
    (d.mountpoint != null && (d.mountpoint === '/snap' || d.mountpoint.startsWith('/snap/')))
  );
}

/** Which group a device tree branch lists under (by its root device). */
export type DeviceGroup = 'physical' | 'virtual' | 'aux' | 'other';

export function deviceGroup(root: StorageBlockDevice): DeviceGroup {
  if (isAuxDevice(root)) return 'aux';
  const c = deviceClass(root);
  if (c === 'disk' || c === 'raid') return 'physical';
  if (c === 'virtualDisk' || c === 'mapper') return 'virtual';
  return 'other';
}

/** Disks with their partitions (and LVM/crypt on them) below, lsblk-like. */
export function deviceTree(devices: readonly StorageBlockDevice[]): DeviceNode[] {
  const names = new Set(devices.map((d) => d.name));
  const children = new Map<string, StorageBlockDevice[]>();
  const roots: StorageBlockDevice[] = [];
  for (const d of devices) {
    if (d.parent && d.parent !== d.name && names.has(d.parent)) {
      const l = children.get(d.parent) ?? [];
      l.push(d);
      children.set(d.parent, l);
    } else roots.push(d);
  }
  const out: DeviceNode[] = [];
  const seen = new Set<StorageBlockDevice>();
  const walk = (d: StorageBlockDevice, depth: number, root: StorageBlockDevice) => {
    if (seen.has(d)) return;
    seen.add(d);
    out.push({ dev: d, depth, root });
    for (const c of children.get(d.name) ?? []) walk(c, depth + 1, root);
  };
  for (const r of roots) walk(r, 0, r);
  return out;
}

/** Directories the core never removes files from (`storage::PROTECTED`). */
const PROTECTED = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/proc',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var/lib',
  '/var/cache/apt',
  '/snap',
];

export function isProtected(path: string): boolean {
  return path === '/' || PROTECTED.some((p) => path === p || path.startsWith(`${p}/`));
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Squarified treemap (Bruls, Huizing, van Wijk) of `values` (any order;
 * zeros get no area) in a `w`×`h` box: one rectangle per value, same index.
 */
export function treemap(values: readonly number[], w: number, h: number): (Rect | null)[] {
  const out: (Rect | null)[] = values.map(() => null);
  const items = values
    .map((v, i) => ({ v: Math.max(0, v), i }))
    .filter((x) => x.v > 0)
    .sort((a, b) => b.v - a.v);
  const total = items.reduce((s, x) => s + x.v, 0);
  if (total <= 0 || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  let box: Rect = { x: 0, y: 0, w, h };
  let row: { a: number; i: number }[] = [];
  const worst = (r: { a: number }[], side: number) => {
    const s = r.reduce((n, x) => n + x.a, 0);
    let max = 0;
    for (const x of r) {
      const m = Math.max((side * side * x.a) / (s * s), (s * s) / (side * side * x.a));
      if (m > max) max = m;
    }
    return max;
  };
  const layout = (r: { a: number; i: number }[]) => {
    const s = r.reduce((n, x) => n + x.a, 0);
    if (box.w >= box.h) {
      const cw = s / box.h;
      let y = box.y;
      for (const x of r) {
        const ch = x.a / cw;
        out[x.i] = { x: box.x, y, w: cw, h: ch };
        y += ch;
      }
      box = { x: box.x + cw, y: box.y, w: box.w - cw, h: box.h };
    } else {
      const ch = s / box.w;
      let x0 = box.x;
      for (const x of r) {
        const cw = x.a / ch;
        out[x.i] = { x: x0, y: box.y, w: cw, h: ch };
        x0 += cw;
      }
      box = { x: box.x, y: box.y + ch, w: box.w, h: box.h - ch };
    }
  };
  for (const it of items) {
    const cell = { a: it.v * scale, i: it.i };
    const side = Math.min(box.w, box.h);
    if (row.length === 0 || worst([...row, cell], side) <= worst(row, side)) {
      row.push(cell);
    } else {
      layout(row);
      row = [cell];
    }
  }
  if (row.length) layout(row);
  return out;
}

export interface Slice<T> {
  item: T | null;
  value: number;
  /** Fraction of the whole, 0..1. */
  share: number;
  start: number;
  end: number;
}

/**
 * Pie slices: the `max - 1` biggest items, the rest folded into one «other»
 * slice (`item: null`). Angles in radians from 12 o'clock, clockwise.
 */
export function pie<T>(items: readonly T[], value: (t: T) => number, max = 8): Slice<T>[] {
  const sorted = [...items].filter((x) => value(x) > 0).sort((a, b) => value(b) - value(a));
  const total = sorted.reduce((s, x) => s + value(x), 0);
  if (total <= 0) return [];
  const head = sorted.length > max ? sorted.slice(0, max - 1) : sorted;
  const rest = sorted.length > max ? sorted.slice(max - 1).reduce((s, x) => s + value(x), 0) : 0;
  const parts: { item: T | null; value: number }[] = head.map((x) => ({
    item: x,
    value: value(x),
  }));
  if (rest > 0) parts.push({ item: null, value: rest });
  let a = 0;
  return parts.map((p) => {
    const share = p.value / total;
    const s: Slice<T> = { ...p, share, start: a, end: a + share * Math.PI * 2 };
    a = s.end;
    return s;
  });
}

/** An SVG path of a donut slice centred at (c, c). */
export function arcPath(c: number, r: number, inner: number, start: number, end: number): string {
  // A whole circle cannot be one arc: draw it a hair short.
  const e = end - start >= Math.PI * 2 ? start + Math.PI * 2 - 1e-4 : end;
  const pt = (rad: number, ang: number) =>
    `${(c + rad * Math.sin(ang)).toFixed(3)} ${(c - rad * Math.cos(ang)).toFixed(3)}`;
  const large = e - start > Math.PI ? 1 : 0;
  return [
    `M ${pt(r, start)}`,
    `A ${r} ${r} 0 ${large} 1 ${pt(r, e)}`,
    `L ${pt(inner, e)}`,
    `A ${inner} ${inner} 0 ${large} 0 ${pt(inner, start)}`,
    'Z',
  ].join(' ');
}

/** `/a/b/c` → [['/', '/'], ['a', '/a'], ['b', '/a/b'], ['c', '/a/b/c']]. */
export function crumbs(path: string): [string, string][] {
  const parts = path.split('/').filter(Boolean);
  const out: [string, string][] = [['/', '/']];
  let acc = '';
  for (const p of parts) {
    acc += `/${p}`;
    out.push([p, acc]);
  }
  return out;
}

/** An absolute path without `.`/`..` steps, as the core accepts it. */
export function cleanPath(input: string): string | null {
  const p = input.trim();
  if (!p.startsWith('/') || /[\n\r\0]/.test(p)) return null;
  if (p.split('/').some((s) => s === '.' || s === '..')) return null;
  const t = p.replace(/\/+$/, '');
  return t === '' ? '/' : t.replace(/\/{2,}/g, '/');
}
