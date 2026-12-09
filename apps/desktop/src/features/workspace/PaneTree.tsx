import { useEffect, useRef, useState } from 'react';
import {
  Columns2,
  FolderTree,
  Globe,
  MoreHorizontal,
  Play,
  Rows2,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { SplitDirection } from '@jafari-terminal/shared-types';

import { runAction } from '../../app/actions';
import {
  belowElement,
  openContextMenuFromKey,
  openContextMenuFromPointer,
  showContextMenu,
  type CtxItem,
  type Point,
} from '../../app/contextMenu';
import { Button, IconButton } from '../../components/Button';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { LoadingState } from '../../shared/ui/loading-state';
import {
  EnvironmentGlow,
  useEnvironmentGlowFramed,
  useSessionEnvironment,
} from '../server/environment';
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

/** Least share of a pane next to a splitter (of the pair it splits). */
const MIN_SHARE = 0.1;
/** Keyboard steps: 2 % of the pair, 8 % with Shift. */
const KEY_STEP = 0.02;
const KEY_BIG_STEP = 0.08;

/**
 * Drag handle between two siblings; moves the boundary between them. The same
 * look and keys as `SplitPane` (a 1 px line, an 8 px grip; arrows, Shift for
 * bigger steps, Home/End, Enter or a double click — equal halves), but on the
 * tree's fractions: a split may have more than two panes, so the primitive
 * (two panes, px) does not fit without changing how splits are stored.
 */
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
  const pair = sizes[index - 1]! + sizes[index]!;
  const share = pair > 0 ? sizes[index - 1]! / pair : 0.5;
  /** Puts the boundary at `first` (a share of the pair), kept off both edges. */
  const place = (first: number) => {
    const left = Math.min(1 - MIN_SHARE, Math.max(MIN_SHARE, first)) * pair;
    const next = [...sizes];
    next[index - 1] = left;
    next[index] = pair - left;
    setSizes(tab.id, path, next);
  };
  return (
    <div
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-orientation={row ? 'vertical' : 'horizontal'}
      aria-label={t('ui3.terminal.pane.resize')}
      aria-valuemin={MIN_SHARE * 100}
      aria-valuemax={(1 - MIN_SHARE) * 100}
      aria-valuenow={Math.round(share * 100)}
      data-slot="pane-splitter"
      className={cn(
        // A 1 px line with an 8 px grip (::after) centred on it, as SplitPane.
        'relative z-10 shrink-0 bg-border outline-none hover:bg-primary/60 focus-visible:bg-primary',
        "after:absolute after:content-['']",
        row
          ? 'w-px cursor-col-resize after:inset-y-0 after:-inset-x-1 focus-visible:w-0.5'
          : 'h-px cursor-row-resize after:inset-x-0 after:-inset-y-1 focus-visible:h-0.5',
      )}
      onKeyDown={(e) => {
        const step = e.shiftKey ? KEY_BIG_STEP : KEY_STEP;
        const back = row ? 'ArrowLeft' : 'ArrowUp';
        const fwd = row ? 'ArrowRight' : 'ArrowDown';
        let next: number | null = null;
        if (e.key === back) next = share - step;
        else if (e.key === fwd) next = share + step;
        else if (e.key === 'Home') next = MIN_SHARE;
        else if (e.key === 'End') next = 1 - MIN_SHARE;
        else if (e.key === 'Enter') next = 0.5;
        if (next === null) return;
        e.preventDefault();
        place(next);
      }}
      onDoubleClick={() => place(0.5)}
      onPointerDown={(e) => {
        const container = ref.current?.parentElement?.parentElement;
        if (!container || e.button !== 0) return;
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        const box = container.getBoundingClientRect();
        const total = row ? box.width : box.height;
        const start = row ? e.clientX : e.clientY;
        const base = [...sizes];
        const move = (ev: PointerEvent) => {
          const delta = ((row ? ev.clientX : ev.clientY) - start) / total;
          const left = Math.min(pair - MIN_SHARE, Math.max(MIN_SHARE, base[index - 1]! + delta));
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
  const env = useSessionEnvironment(pane?.sessionId);
  // Under a server's section bar the whole area glows already (ServerWorkspace).
  const framed = useEnvironmentGlowFramed();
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
          {/* A server's terminal glows in its environment's colour (ADR-0039, was a
              red frame for Production in ADR-0020). The glow is an overlay; the
              transparent 1 px border stays, so panes keep the geometry they always
              had and the fit addon inside sees no difference. */}
          <div
            className="relative isolate min-h-0 flex-1 border border-transparent bg-terminal"
            data-env={env === 'none' ? undefined : env}
          >
            <TerminalPane key={session.id} sessionId={session.id} focused={focused && !searching} />
            {/* Over the terminal's canvas, under its scrollbar and the pane's own controls. */}
            {!framed && <EnvironmentGlow env={env} className="z-[4]" />}
            {searching ? (
              <SearchBar sessionId={session.id} />
            ) : (
              <PaneActions tab={tab} paneId={paneId} ssh={pane.spec.type === 'ssh'} />
            )}
          </div>
        </>
      ) : (
        <div className="flex flex-1 flex-col bg-terminal text-muted-foreground">
          {starting ? (
            <LoadingState
              variant="block"
              label={t('ui3.terminal.pane.starting', { name: specLabel(pane.spec) })}
            />
          ) : (
            <EmptyState
              icon={<Globe />}
              title={pane.spec.type === 'ssh' ? specLabel(pane.spec) : 'Сессия не запущена'}
              description={
                pane.spec.type === 'ssh' ? 'SSH-сессия не подключена' : 'Локальный терминал'
              }
              action={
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
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

/** How close to the pane's top edge the pointer brings up its actions, px. */
const ACTIONS_ZONE = 48;

/**
 * The pane's compact toolbar (ТЗ §10): a few icon buttons in its top-right
 * corner — find, font size, split, files beside the terminal, the pane menu.
 * It takes no room from the terminal (the grid and the PTY size do not change)
 * and appears only while the pointer is near the pane's top edge or a button
 * has the keyboard; with mouse reporting on (tmux, mc, htop) it stays away, the
 * corner belongs to the program. Every command is also in the pane's context
 * menu and on the keyboard.
 */
function PaneActions({ tab, paneId, ssh }: { tab: TerminalTab; paneId: string; ssh: boolean }) {
  const [near, setNear] = useState(false);
  const zone = useRef<HTMLDivElement>(null);
  const store = useLayout.getState;
  const focus = () => store().focusPane(paneId);
  const hybrid = tabMode(tab) === 'hybrid';

  // The pointer is watched on the pane (the bar's parent), not over the
  // terminal: no element covers the text to catch it.
  useEffect(() => {
    const host = zone.current?.parentElement;
    if (!host) return;
    const move = (e: PointerEvent) => {
      const r = host.getBoundingClientRect();
      const next = e.clientY - r.top <= ACTIONS_ZONE && !programWantsMouse(paneId);
      setNear((was) => (was === next ? was : next));
    };
    const leave = () => setNear(false);
    host.addEventListener('pointermove', move);
    host.addEventListener('pointerleave', leave);
    return () => {
      host.removeEventListener('pointermove', move);
      host.removeEventListener('pointerleave', leave);
    };
  }, [paneId]);

  return (
    <div
      ref={zone}
      role="toolbar"
      aria-label={t('ui3.terminal.pane.actions')}
      data-slot="pane-actions"
      data-visible={near || undefined}
      className={cn(
        'absolute top-1 right-1 z-10 flex items-center gap-0.5 rounded-lg bg-popover/95 p-0.5 shadow-float ring-1 ring-border transition-opacity duration-(--motion-micro) ring-inset',
        'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 data-visible:pointer-events-auto data-visible:opacity-100',
      )}
    >
      <IconButton
        label={t('ui3.terminal.pane.find')}
        icon={<Search size={16} />}
        onClick={() => {
          focus();
          void runAction({ type: 'search' });
        }}
      />
      <IconButton
        label={t('ui3.terminal.pane.fontSmaller')}
        icon={<ZoomOut size={16} />}
        onClick={() => void runAction({ type: 'fontZoom', delta: -1 })}
      />
      <IconButton
        label={t('ui3.terminal.pane.fontLarger')}
        icon={<ZoomIn size={16} />}
        onClick={() => void runAction({ type: 'fontZoom', delta: 1 })}
      />
      <IconButton
        label={t('ui3.terminal.pane.splitRight')}
        icon={<Columns2 size={16} />}
        onClick={() => {
          focus();
          void store().split('row');
        }}
      />
      <IconButton
        label={t('ui3.terminal.pane.splitDown')}
        icon={<Rows2 size={16} />}
        onClick={() => {
          focus();
          void store().split('column');
        }}
      />
      {ssh && (
        <IconButton
          label={hybrid ? t('ui3.terminal.pane.hideFiles') : t('ui3.terminal.pane.showFiles')}
          icon={<FolderTree size={16} />}
          pressed={hybrid}
          onClick={() => {
            focus();
            if (hybrid) store().setServerView(tab.id, { mode: 'visual' });
            else store().setServerView(tab.id, { mode: 'hybrid', section: 'files' });
          }}
        />
      )}
      <IconButton
        label={t('ui3.terminal.pane.more')}
        icon={<MoreHorizontal size={16} />}
        onClick={(e) => void showContextMenu(paneMenu(paneId), belowElement(e.currentTarget))}
      />
    </div>
  );
}
