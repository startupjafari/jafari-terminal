import {
  useId,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeftRight,
  ChevronRight,
  Folder,
  History,
  Network,
  Plus,
  Server,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';

import {
  belowElement,
  openContextMenuFromKey,
  openContextMenuFromPointer,
  type CtxItem,
  type Point,
} from '../../app/contextMenu';
import { isMac } from '../../app/platform';
import { GroupIcon } from '../../components/GroupIcon';
import { cn } from '../../shared/lib/utils';
import { dragKind, readGroupDrag, readServerDrag, startGroupDrag, startServerDrag } from './dnd';
import { dropGroupFor, rowProfile, teamRowTitle, type SidebarRow, type StatusTone } from './tree';
// ── s7c: automation nav row ──
import { Workflow } from 'lucide-react';
import type { NavTarget } from './tree';
// ── end s7c ──

/** Selecting with the pointer (or Space) opens what a row stands for; arrows only move. */
export type SelectHow = 'click' | 'move';

/** The «+» at the end of a section header: what it creates. */
export interface RowAdd {
  label: string;
  /** Shown in the tooltip, e.g. `Ctrl+T`. */
  chord?: string | null;
  run: () => void;
}

export interface SidebarTreeProps {
  label: string;
  rows: readonly SidebarRow[];
  /**
   * The row picked in the tree (click, arrows), or null: then the current
   * place is the selection. One row is highlighted — this one, else `current`.
   */
  selected: string | null;
  /** The row standing for what the main area shows (`aria-current`). */
  current: string | null;
  /**
   * The keyboard focus went to another part of the window (not a menu the
   * tree opened, not another app): the sidebar drops its own pick then.
   */
  onLeave?: () => void;
  onSelect: (row: SidebarRow, how: SelectHow) => void;
  /** Enter, or a double click on a row without children. */
  onActivate: (row: SidebarRow) => void;
  onToggle: (row: SidebarRow, expanded: boolean) => void;
  /** The context menu of a row, or of the empty space (`null`). */
  menu: (row: SidebarRow | null) => readonly CtxItem[];
  /** Delete (⌘⌫ on macOS). */
  onDelete?: (row: SidebarRow) => void;
  /** Servers dropped on a group (`null`: out of any group). */
  onMoveServers: (ids: string[], groupId: string | null) => void;
  /** A group dropped before or after another. */
  onMoveGroup: (id: string, target: string, place: 'before' | 'after') => void;
  /** The «+» of a section header (shown on hover), if it has one. */
  addFor?: (row: SidebarRow) => RowAdd | null;
  /** Shown when there are no rows (nothing matches the filter). */
  empty?: ReactNode;
}

const TYPEAHEAD_MS = 700;
/** Focus arriving this soon after a press came from the mouse. */
const POINTER_FOCUS_MS = 400;

const TONE: Record<StatusTone, string> = {
  ok: 'bg-success',
  busy: 'bg-warning',
  error: 'bg-destructive',
  off: 'bg-muted-foreground/50',
};

const NAV_ICON: Record<NavTarget, LucideIcon> = {
  terminals: SquareTerminal,
  servers: Network,
  // ── s7c: automation nav row ──
  automation: Workflow,
  // ── end s7c ──
};

type Drop = { key: string; place: 'into' | 'before' | 'after' };

function RowIcon({ row }: { row: SidebarRow }) {
  const n = row.node;
  switch (n.kind) {
    case 'nav': {
      const Icon = NAV_ICON[n.target];
      return <Icon className="size-4 shrink-0" aria-hidden />;
    }
    case 'group':
      return <GroupIcon icon={n.group.icon} color={n.group.color} size={16} />;
    case 'server':
      return <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    case 'tunnel':
      return <ArrowLeftRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    case 'recent':
      return <History className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    case 'add':
      return <Plus className="size-4 shrink-0" aria-hidden />;
    // Team mode: a server group of the catalog and a team server.
    case 'teamGroup':
      return <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    case 'teamServer':
      return <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
    case 'section':
      return null;
  }
}

/**
 * The sidebar's source list (Apple HIG «Sidebars», WAI-ARIA tree): one Tab
 * stop, the selected row is the active descendant. ↑/↓ Home/End move,
 * → opens a folder or steps into it, ← closes it or steps out, Enter opens or
 * connects, Delete removes, letters find a row by name, Shift+F10 / the Menu
 * key open its context menu. Servers drag onto a group (or the Группы header:
 * out of any group); groups drag onto groups to reorder. A section header's
 * «+» shows on hover — the context menus have the same commands for the
 * keyboard.
 *
 * Rows are `--h-sidebar-row` high (34/36 px) and run edge to edge: 12 px (`--pad-x`) on both
 * sides, 16 px (`--indent`) more on the left per level; the disclosure
 * triangle and the icon sit side by side, so a child's triangle lines up
 * under its parent's icon. Counts end at the right edge; zero is not shown.
 */
export function SidebarTree({
  label,
  rows,
  selected,
  current,
  onLeave,
  onSelect,
  onActivate,
  onToggle,
  menu,
  onDelete,
  onMoveServers,
  onMoveGroup,
  addFor,
  empty,
}: SidebarTreeProps) {
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: Number.NEGATIVE_INFINITY });
  const lastPointer = useRef(Number.NEGATIVE_INFINITY);
  const [drop, setDrop] = useState<Drop | null>(null);
  // One highlighted row: the pick, else the current place (a pick that is no
  // longer listed — filtered out, deleted — gives way to it too).
  const picked = selected !== null && rows.some((r) => r.key === selected) ? selected : null;
  const active = picked ?? current;
  const index = active === null ? -1 : rows.findIndex((r) => r.key === active);
  const domId = (i: number) => `${uid}-row${i}`;

  const select = (i: number, how: SelectHow) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, i))];
    if (!row) return;
    onSelect(row, how);
    document.getElementById(domId(rows.indexOf(row)))?.scrollIntoView({ block: 'nearest' });
  };

  const menuAnchor = (): Point => {
    const el = index >= 0 ? document.getElementById(domId(index)) : null;
    if (el) return belowElement(el);
    const r = root.current?.getBoundingClientRect();
    return { x: Math.round(r?.left ?? 0), y: Math.round(r?.top ?? 0) };
  };

  const findTyped = (key: string, now: number): number => {
    const text = (now - typed.current.at < TYPEAHEAD_MS ? typed.current.text : '') + key;
    typed.current = { text, at: now };
    // The same letter again cycles through the rows starting with it.
    const repeat = [...text].every((ch) => ch === text[0]);
    const needle = repeat ? text[0]! : text;
    const from = repeat ? index + 1 : Math.max(index, 0);
    for (let k = 0; k < rows.length; k++) {
      const i = (from + k) % rows.length;
      if (rows[i]!.label.toLocaleLowerCase().startsWith(needle)) return i;
    }
    return -1;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = index >= 0 ? rows[index] : undefined;
    if (openContextMenuFromKey(e, () => menu(row ?? null), menuAnchor)) return;
    if (e.target !== e.currentTarget || e.altKey || rows.length === 0) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        select(index < 0 ? 0 : index + 1, 'move');
        return;
      case 'ArrowUp':
        e.preventDefault();
        select(index < 0 ? 0 : index - 1, 'move');
        return;
      case 'Home':
        e.preventDefault();
        select(0, 'move');
        return;
      case 'End':
        e.preventDefault();
        select(rows.length - 1, 'move');
        return;
      case 'ArrowRight':
        if (!row) return;
        e.preventDefault();
        if (row.expandable && !row.expanded) onToggle(row, true);
        else if (row.expanded && rows[index + 1]?.parent === row.key) select(index + 1, 'move');
        return;
      case 'ArrowLeft':
        if (!row) return;
        e.preventDefault();
        if (row.expanded) onToggle(row, false);
        else if (row.parent)
          select(
            rows.findIndex((r) => r.key === row.parent),
            'move',
          );
        return;
      case 'Enter':
        if (!row || mod || e.shiftKey) return;
        e.preventDefault();
        onActivate(row);
        return;
      case 'Delete':
      case 'Backspace': {
        const isDelete = e.key === 'Delete' ? !mod : isMac && e.metaKey;
        if (!row || !isDelete || !onDelete) return;
        e.preventDefault();
        onDelete(row);
        return;
      }
      default: {
        const typing = !!typed.current.text && e.timeStamp - typed.current.at < TYPEAHEAD_MS;
        if (e.key === ' ' && !typing) {
          if (!row) return;
          e.preventDefault();
          onSelect(row, 'click');
          return;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
          const hit = findTyped(e.key.toLocaleLowerCase(), e.timeStamp);
          if (hit >= 0) {
            e.preventDefault();
            select(hit, 'move');
          }
        }
      }
    }
  };

  // ---- Drag and drop.
  const dropFor = (e: DragEvent<HTMLElement>, row: SidebarRow): Drop | null => {
    const kind = dragKind(e.dataTransfer);
    if (kind === 'servers') {
      const groupId = dropGroupFor(row);
      if (groupId === undefined) return null;
      // A server row stands for the folder (or the section) it is in.
      const key = row.node.kind === 'server' ? row.parent! : row.key;
      return { key, place: 'into' };
    }
    if (kind === 'group' && row.node.kind === 'group') {
      const r = e.currentTarget.getBoundingClientRect();
      return { key: row.key, place: e.clientY < r.top + r.height / 2 ? 'before' : 'after' };
    }
    return null;
  };
  const onDragOver = (e: DragEvent<HTMLElement>, row: SidebarRow) => {
    const d = dropFor(e, row);
    if (!d) {
      if (drop) setDrop(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (drop?.key !== d.key || drop.place !== d.place) setDrop(d);
  };
  const onDrop = (e: DragEvent<HTMLElement>, row: SidebarRow) => {
    const d = dropFor(e, row);
    setDrop(null);
    if (!d) return;
    e.preventDefault();
    if (d.place === 'into') {
      const ids = readServerDrag(e.dataTransfer);
      const groupId = dropGroupFor(row);
      if (ids.length && groupId !== undefined) onMoveServers(ids, groupId);
      return;
    }
    const id = readGroupDrag(e.dataTransfer);
    if (id && row.node.kind === 'group' && id !== row.node.group.id)
      onMoveGroup(id, row.node.group.id, d.place);
  };
  const onDragStart = (e: DragEvent<HTMLElement>, row: SidebarRow) => {
    const p = rowProfile(row);
    if (p) startServerDrag(e.dataTransfer, [p.id]);
    else if (row.node.kind === 'group') startGroupDrag(e.dataTransfer, row.node.group.id);
  };

  const onContextMenu = (e: MouseEvent<HTMLElement>, row: SidebarRow | null) => {
    if (row) onSelect(row, 'move');
    openContextMenuFromPointer(e, () => menu(row));
  };

  return (
    <div
      ref={root}
      role="tree"
      aria-label={label}
      aria-activedescendant={index >= 0 ? domId(index) : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onMouseDownCapture={(e) => {
        lastPointer.current = e.timeStamp;
      }}
      onFocus={(e) => {
        // Tabbing in lands on the current place (or the first row); a click picks its own.
        if (e.target !== e.currentTarget || index >= 0 || rows.length === 0) return;
        if (e.timeStamp - lastPointer.current < POINTER_FOCUS_MS) return;
        onSelect(rows[0]!, 'move');
      }}
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (to instanceof Node && e.currentTarget.contains(to)) return;
        // A menu drawn in the page (Windows) is the tree's own; with no new
        // target the window lost the focus (another app, a native menu).
        if (to instanceof Element && to.closest('[role="menu"]')) return;
        if (!to && !document.hasFocus()) return;
        onLeave?.();
      }}
      onContextMenu={(e) => onContextMenu(e, null)}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
          setDrop(null);
      }}
      className="group/tree flex min-h-full flex-col outline-none"
    >
      {rows.length === 0 && empty}
      {rows.map((row, i) => {
        const n = row.node;
        const isSection = n.kind === 'section';
        const isActive = i === index;
        const isCurrent = row.key === current;
        const target = drop?.key === row.key ? drop.place : null;
        const draggable = n.kind === 'group' || rowProfile(row) !== null;
        const profile = rowProfile(row);
        const add = addFor?.(row) ?? null;
        return (
          <div
            key={row.key}
            id={domId(i)}
            role="treeitem"
            aria-level={row.level}
            aria-posinset={row.pos}
            aria-setsize={row.size}
            aria-expanded={row.expandable ? row.expanded : undefined}
            aria-selected={isActive}
            aria-current={isCurrent ? 'page' : undefined}
            aria-label={row.label}
            aria-description={row.status?.text}
            data-key={row.key}
            data-drop={target ?? undefined}
            draggable={draggable || undefined}
            title={
              profile
                ? `${row.label} — ${profile.username}@${profile.host}${row.status ? ` — ${row.status.text}` : ''}`
                : n.kind === 'teamServer'
                  ? `${teamRowTitle(n.server)}${row.status ? ` — ${row.status.text}` : ''}`
                  : undefined
            }
            onClick={() => onSelect(row, 'click')}
            onDoubleClick={() => {
              // The click already ran it.
              if (n.kind === 'add') return;
              if (row.expandable && (n.kind === 'group' || n.kind === 'teamGroup' || isSection))
                onToggle(row, !row.expanded);
              else onActivate(row);
            }}
            onContextMenu={(e) => onContextMenu(e, row)}
            onDragStart={(e) => onDragStart(e, row)}
            onDragOver={(e) => onDragOver(e, row)}
            onDrop={(e) => onDrop(e, row)}
            onDragEnd={() => setDrop(null)}
            className={cn(
              'group/row flex h-(--h-sidebar-row) shrink-0 cursor-default items-center gap-2 pr-(--pad-x) text-sm select-none',
              isSection
                ? 'text-xs font-semibold tracking-wide text-muted-foreground uppercase'
                : n.kind === 'add'
                  ? 'text-muted-foreground hover:text-foreground'
                  : 'text-foreground',
              // Exactly one highlighted row (the pick, else the current
              // place); hover is grey and the keyboard focus is a ring, so
              // neither reads as a second current row.
              isActive
                ? cn('bg-selection text-primary', !isSection && 'font-medium')
                : 'hover:bg-accent',
              isActive &&
                'group-focus-visible/tree:outline group-focus-visible/tree:outline-2 group-focus-visible/tree:-outline-offset-2 group-focus-visible/tree:outline-ring',
              target === 'into' && 'bg-primary/15 ring-1 ring-primary ring-inset',
              target === 'before' && 'shadow-[inset_0_2px_0_var(--primary)]',
              target === 'after' && 'shadow-[inset_0_-2px_0_var(--primary)]',
            )}
            style={{
              paddingLeft: `calc(var(--pad-x) + ${row.level - 1} * var(--indent))`,
            }}
          >
            <span className="flex shrink-0 items-center">
              <span
                aria-hidden
                className="flex size-4 items-center justify-center text-muted-foreground"
                onClick={(e) => {
                  if (!row.expandable) return;
                  // The disclosure triangle opens/closes without selecting.
                  e.stopPropagation();
                  onToggle(row, !row.expanded);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                {row.expandable && (
                  <ChevronRight
                    className={cn('size-4 transition-transform', row.expanded && 'rotate-90')}
                  />
                )}
              </span>
              <RowIcon row={row} />
            </span>
            {/* A cut name shows in full on hover (a server row's tooltip has it too). */}
            <span
              className="min-w-0 flex-1 truncate"
              title={profile || n.kind === 'teamServer' ? undefined : row.label}
            >
              {row.label}
            </span>
            {row.status && (
              <span
                aria-hidden
                className={cn('size-2 shrink-0 rounded-full', TONE[row.status.tone])}
              />
            )}
            {!!row.count && (
              <span
                aria-hidden
                className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums"
              >
                {row.count}
              </span>
            )}
            {add && (
              <button
                type="button"
                // One Tab stop for the tree: the keyboard has the header's context menu.
                tabIndex={-1}
                aria-label={add.label}
                title={add.chord ? `${add.label} (${add.chord})` : add.label}
                // Keeps the focus where it was (the dialog it opens takes it).
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  add.run();
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                className={cn(
                  'grid size-(--h-control-row) shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 transition-[opacity,color,background-color] hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100',
                  'group-focus-within/row:opacity-100 group-hover/row:opacity-100',
                  isActive && 'opacity-100',
                )}
              >
                <Plus className="size-4" aria-hidden />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
