import { useRef } from 'react';
import { Globe, Loader2, Play } from 'lucide-react';
import type { SplitDirection } from '@jafari-terminal/shared-types';

import { runAction } from '../../app/actions';
import {
  openContextMenuFromKey,
  openContextMenuFromPointer,
  type CtxItem,
  type Point,
} from '../../app/contextMenu';
import { Button } from '../../components/Button';
import { cn } from '../../shared/lib/utils';
import { tabMode } from '../server/mode';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { SessionBanner } from '../terminal/SessionBanner';
import { TerminalPane } from '../terminal/TerminalPane';
import { SearchBar } from '../terminal/SearchBar';
import { getTerm } from '../terminal/registry';
import { useBroadcast } from '../../stores/broadcast';
import { useUi } from '../../stores/ui';
import { findTab, leaves, type Node, type TerminalTab } from './layout';
import { isProductionGroup, useSessionGroup } from './serverGroup';
import { specLabel } from './titles';

/**
 * The pane's context menu, for its own session. Built when it opens: Copy is
 * enabled only with a selection, Paste only while the session is connected
 * (HIG: Copy/Paste are disabled, not hidden).
 */
export function paneMenu(paneId: string): CtxItem[] {
  const store = useLayout.getState();
  const pane = store.layout.panes[paneId];
  if (!pane) return [];
  const tab = findTab(store.layout, paneId);
  // The terminal actions work on the focused pane: make it this one.
  const focus = () => store.focusPane(paneId);
  const split = (direction: SplitDirection) => () => {
    focus();
    return store.split(direction);
  };
  const paneItems: CtxItem[] = [
    { label: 'Разделить вправо', action: split('row') },
    { label: 'Разделить вниз', action: split('column') },
    { label: 'Закрыть панель', action: () => store.closePane(paneId) },
  ];
  const session = pane.sessionId ? useSessions.getState().sessions[pane.sessionId] : undefined;
  const handle = pane.sessionId ? getTerm(pane.sessionId) : undefined;
  if (!session || !handle) {
    return [
      !store.starting[paneId] && {
        label: pane.spec.type === 'ssh' ? 'Подключить' : 'Запустить',
        action: () => {
          focus();
          return store.startPane(paneId);
        },
      },
      'separator',
      ...paneItems,
    ];
  }
  const { term } = handle;
  return [
    {
      label: 'Копировать',
      enabled: term.hasSelection(),
      action: () => {
        focus();
        return runAction({ type: 'copy' });
      },
    },
    {
      label: 'Вставить',
      enabled: session.state === 'connected',
      action: () => {
        focus();
        return runAction({ type: 'paste' });
      },
    },
    { label: 'Выделить всё', action: () => term.selectAll() },
    'separator',
    {
      label: 'Найти…',
      action: () => {
        focus();
        return runAction({ type: 'search' });
      },
    },
    {
      label: 'Очистить',
      action: () => {
        term.clear();
        term.focus();
      },
    },
    'separator',
    pane.spec.type === 'ssh' &&
      tab && {
        label: tabMode(tab) === 'hybrid' ? 'Скрыть файлы сервера' : 'Файлы сервера рядом',
        action: () => {
          focus();
          const store = useLayout.getState();
          if (tabMode(tab) === 'hybrid') store.setServerView(tab.id, { mode: 'visual' });
          else store.setServerView(tab.id, { mode: 'hybrid', section: 'files' });
        },
      },
    ...paneItems,
  ];
}

/**
 * Where the keyboard opens the pane's menu: under the text cursor (xterm keeps
 * its input element there), else near the pane's top-left corner.
 */
function cursorPoint(pane: HTMLElement): Point {
  const input = pane.querySelector('.xterm-helper-textarea');
  const r = (input ?? pane).getBoundingClientRect();
  return input
    ? { x: Math.round(r.left), y: Math.round(r.bottom) }
    : { x: Math.round(r.left + 8), y: Math.round(r.top + 8) };
}

/**
 * With mouse reporting on (tmux, htop, mc, vim with `mouse=a`) a right click
 * belongs to the program in the terminal; Shift+right click still opens the menu
 * (as in GNOME Terminal and iTerm2).
 */
function programWantsMouse(paneId: string): boolean {
  const sid = useLayout.getState().layout.panes[paneId]?.sessionId;
  const term = sid ? getTerm(sid)?.term : undefined;
  return !!term && term.modes.mouseTrackingMode !== 'none';
}

/** Renders one tab's split tree. */
export function PaneTree({ tab }: { tab: TerminalTab }) {
  const multi = leaves(tab.root).length > 1;
  return <NodeView tab={tab} node={tab.root} path={[]} multi={multi} />;
}

function NodeView({
  tab,
  node,
  path,
  multi,
}: {
  tab: TerminalTab;
  node: Node;
  path: number[];
  multi: boolean;
}) {
  if (node.type === 'leaf') return <PaneView tab={tab} paneId={node.paneId} multi={multi} />;
  const row = node.direction === 'row';
  return (
    <div className={`flex h-full min-h-0 w-full min-w-0 ${row ? 'flex-row' : 'flex-col'}`}>
      {node.children.map((child, i) => (
        <div key={i} className="contents">
          {i > 0 && <Splitter tab={tab} path={path} index={i} sizes={node.sizes} row={row} />}
          <div className="relative min-h-0 min-w-0" style={{ flex: `${node.sizes[i]} 1 0` }}>
            <NodeView tab={tab} node={child} path={[...path, i]} multi={multi} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Drag handle between two siblings; moves the boundary between them. */
function Splitter({
  tab,
  path,
  index,
  sizes,
  row,
}: {
  tab: TerminalTab;
  path: number[];
  index: number;
  sizes: number[];
  row: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const setSizes = useLayout((s) => s.setSizes);
  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation={row ? 'vertical' : 'horizontal'}
      aria-label="Граница панелей"
      className={`shrink-0 bg-border hover:bg-primary ${row ? 'w-1 cursor-col-resize' : 'h-1 cursor-row-resize'}`}
      onPointerDown={(e) => {
        const container = ref.current?.parentElement;
        if (!container) return;
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        const box = container.getBoundingClientRect();
        const total = row ? box.width : box.height;
        const start = row ? e.clientX : e.clientY;
        const base = [...sizes];
        const pair = base[index - 1]! + base[index]!;
        const move = (ev: PointerEvent) => {
          const delta = ((row ? ev.clientX : ev.clientY) - start) / total;
          const left = Math.min(pair - 0.1, Math.max(0.1, base[index - 1]! + delta));
          const next = [...base];
          next[index - 1] = left;
          next[index] = pair - left;
          setSizes(tab.id, path, next);
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      }}
    />
  );
}

function PaneView({ tab, paneId, multi }: { tab: TerminalTab; paneId: string; multi: boolean }) {
  const pane = useLayout((s) => s.layout.panes[paneId]);
  const isActiveTab = useLayout((s) => s.layout.activeTab === tab.id);
  const starting = useLayout((s) => !!s.starting[paneId]);
  const { focusPane, startPane } = useLayout();
  const session = useSessions((s) => (pane?.sessionId ? s.sessions[pane.sessionId] : undefined));
  const broadcast = useBroadcast((s) => !!pane?.sessionId && s.ids.includes(pane.sessionId));
  const searching = useUi((s) => !!pane?.sessionId && s.search === pane.sessionId);
  const production = isProductionGroup(useSessionGroup(pane?.sessionId));
  if (!pane) return null;
  const focused = isActiveTab && tab.activePane === paneId;
  const border = broadcast
    ? 'border-2 border-warning'
    : multi
      ? `border ${focused ? 'border-primary/70' : 'border-transparent'}`
      : '';

  return (
    <div
      className={`absolute inset-0 flex flex-col ${border}`}
      data-broadcast={broadcast || undefined}
      onMouseDownCapture={() => !focused && focusPane(paneId)}
      onContextMenu={(e) => {
        const inTerminal = e.target instanceof Element && e.target.closest('.xterm') !== null;
        if (inTerminal && !e.shiftKey && programWantsMouse(paneId)) return;
        openContextMenuFromPointer(e, () => paneMenu(paneId));
      }}
      // Capture: decide before xterm turns Shift+F10 into an escape sequence.
      onKeyDownCapture={(e) => {
        const el = e.currentTarget;
        openContextMenuFromKey(
          e,
          () => paneMenu(paneId),
          () => cursorPoint(el),
        );
      }}
      data-pane={paneId}
    >
      {session ? (
        <>
          <SessionBanner session={session} />
          {/* A Production server's terminal is framed in red (ADR-0020). The 1 px
              border is always there (transparent otherwise): panes keep the same
              geometry, and the fit addon inside sees no difference. */}
          <div
            className={cn(
              'relative min-h-0 flex-1 border bg-terminal',
              production ? 'border-destructive' : 'border-transparent',
            )}
            data-production={production || undefined}
          >
            <TerminalPane key={session.id} sessionId={session.id} focused={focused && !searching} />
            {searching && <SearchBar sessionId={session.id} />}
          </div>
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-terminal text-muted-foreground">
          {starting ? (
            <>
              <Loader2 size={24} className="animate-spin text-primary" />
              <p className="text-sm">Запуск {specLabel(pane.spec)}…</p>
            </>
          ) : (
            <>
              <span className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <Globe size={24} />
              </span>
              <div className="flex flex-col items-center gap-1">
                <p className="text-sm font-semibold text-foreground">
                  {pane.spec.type === 'ssh' ? specLabel(pane.spec) : 'Сессия не запущена'}
                </p>
                <p className="text-xs">
                  {pane.spec.type === 'ssh' ? 'SSH-сессия не подключена' : 'Локальный терминал'}
                </p>
              </div>
              <Button
                variant="primary"
                icon={<Play size={16} />}
                autoFocus={focused}
                onClick={() => {
                  focusPane(paneId);
                  void startPane(paneId);
                }}
              >
                {pane.spec.type === 'ssh' ? 'Подключить' : 'Запустить'}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
