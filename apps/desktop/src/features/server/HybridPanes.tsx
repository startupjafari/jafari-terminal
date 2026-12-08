import { useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronUp,
  FolderTree,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react';

import { IconButton } from '../../components/Button';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { useLayout } from '../../stores/layout';
import { useStatusBar } from '../../layouts/statusBarStore';
import { CHIP_IDS, chipView, TONE_CLASS } from '../metrics/chips';
import { freshSample, useMetrics } from '../metrics/store';
import { useNow } from '../metrics/summary';
import type { TerminalTab } from '../workspace/layout';
import {
  clampHybrid,
  HYBRID_DEFAULT_WIDTH,
  HYBRID_MAX,
  HYBRID_MIN,
  useHybridFolded,
  useHybridWidth,
} from './hybrid';
import { sideSection } from './mode';
import { sectionById } from './sections';

/**
 * The hybrid layout's panes (ТЗ §28 «Hybrid Workspace»: the terminal, the
 * file manager, a chosen module and the server's state at once). Their sizes
 * are kept per tab in the workspace (`ServerView.sideWidth`, `filesHeight`,
 * `filesClosed`), so every tab reopens as it was left — across restarts too.
 */

export const FILES_MIN = 120;
export const FILES_MAX = 2000;
export const FILES_DEFAULT = 240;

export function clampFiles(px: number): number {
  if (!Number.isFinite(px)) return FILES_DEFAULT;
  return Math.min(FILES_MAX, Math.max(FILES_MIN, Math.round(px)));
}

/** Keyboard steps of the hybrid dividers, px (Shift: four times as far). */
const KEY_STEP = 24;

/** Drags a handle: `onMove(delta px)` live, `onDone()` once released. */
function dragHandle(
  e: React.PointerEvent<HTMLDivElement>,
  axis: 'x' | 'y',
  onMove: (delta: number) => void,
  onDone: () => void,
) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.currentTarget.setPointerCapture?.(e.pointerId);
  const start = axis === 'x' ? e.clientX : e.clientY;
  const move = (ev: PointerEvent) => onMove((axis === 'x' ? ev.clientX : ev.clientY) - start);
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    onDone();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/**
 * The divider of a hybrid pane: sits on the pane's edge (the pane is a sibling
 * of the terminal, laid out by ServerWorkspace, so `SplitPane` cannot wrap both),
 * with the primitive's look and keys — a 1 px line lit on hover and focus, an
 * 8 px grip; arrows (Shift — bigger steps), Home/End, Enter or a double click
 * for the default size.
 */
function EdgeHandle({
  axis,
  label,
  value,
  min,
  max,
  onKeyResize,
  onReset,
  onPointerDown,
}: {
  /** `x`: the left edge of a column; `y`: the top edge of a row. */
  axis: 'x' | 'y';
  label: string;
  value: number;
  min: number;
  max: number;
  /** A new size from the keyboard. */
  onKeyResize: (px: number) => void;
  onReset: () => void;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
}) {
  // Towards the terminal grows the pane: left for the column, up for the files.
  const grow = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
  const shrink = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      data-slot="hybrid-divider"
      className={cn(
        'group/edge absolute z-10 outline-none',
        axis === 'x'
          ? 'inset-y-0 -left-1 w-2 cursor-col-resize'
          : 'inset-x-0 -top-1 h-2 cursor-row-resize',
      )}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
        let next: number | null = null;
        if (e.key === grow) next = value + step;
        else if (e.key === shrink) next = value - step;
        else if (e.key === 'Home') next = min;
        else if (e.key === 'End') next = max;
        else if (e.key === 'Enter') {
          e.preventDefault();
          onReset();
          return;
        }
        if (next === null) return;
        e.preventDefault();
        onKeyResize(next);
      }}
    >
      {/* The visible line, over the pane's own border. */}
      <span
        aria-hidden
        className={cn(
          'absolute bg-transparent group-hover/edge:bg-primary/60 group-focus-visible/edge:bg-primary',
          axis === 'x' ? 'inset-y-0 left-1 w-px' : 'inset-x-0 top-1 h-px',
        )}
      />
    </div>
  );
}

/**
 * The module column on the right: resizable; its width is the tab's own,
 * else the last width used in any tab. It folds to a narrow strip (ТЗ §10: the
 * explorer beside the terminal can be put away) — the section is unmounted
 * then, so a folded column polls nothing; the terminal never remounts.
 */
export function HybridColumn({
  tab,
  sessionId,
  children,
}: {
  tab: TerminalTab;
  sessionId: string;
  children: ReactNode;
}) {
  const lastUsed = useHybridWidth((s) => s.width);
  const setLastUsed = useHybridWidth((s) => s.setWidth);
  const folded = useHybridFolded((s) => !!s.folded[tab.id]);
  const setFolded = useHybridFolded((s) => s.setFolded);
  const setServerView = useLayout((s) => s.setServerView);
  const saved = tab.server?.sideWidth;
  const width = saved ? clampHybrid(saved) : lastUsed;
  const [dragging, setDragging] = useState<number | null>(null);
  const shown = dragging ?? width;
  const side = sectionById(sideSection(tab));
  const commit = (px: number) => {
    const w = clampHybrid(px);
    setServerView(tab.id, { sideWidth: w });
    setLastUsed(w);
  };

  if (folded) {
    return (
      <aside
        aria-label={`${t('hybrid.side')}: ${t(side.label)}`}
        className="flex min-h-0 w-(--h-toolbar) shrink-0 flex-col items-center gap-1 border-l border-border bg-card py-1"
      >
        <IconButton
          label={t('ui3.terminal.hybrid.unfold', { name: t(side.label) })}
          icon={<PanelRightOpen size={16} />}
          side="left"
          aria-expanded={false}
          onClick={() => setFolded(tab.id, false)}
        />
        <side.icon aria-hidden className="size-(--icon) text-muted-foreground" />
      </aside>
    );
  }

  return (
    <aside
      className="relative flex min-h-0 shrink-0 flex-col border-l border-border bg-card"
      style={{ width: shown }}
    >
      <EdgeHandle
        axis="x"
        label={t('hybrid.resize')}
        value={shown}
        min={HYBRID_MIN}
        max={HYBRID_MAX}
        onKeyResize={commit}
        onReset={() => commit(HYBRID_DEFAULT_WIDTH)}
        onPointerDown={(e) => {
          let last = width;
          dragHandle(
            e,
            'x',
            (dx) => {
              last = clampHybrid(width - dx);
              setDragging(last);
            },
            () => {
              setDragging(null);
              commit(last);
            },
          );
        }}
      />
      <PaneHeader
        icon={<side.icon aria-hidden className="size-(--icon)" />}
        title={t(side.label)}
        toggle={
          <IconButton
            label={t('ui3.terminal.hybrid.fold', { name: t(side.label) })}
            icon={<PanelRightClose size={16} />}
            aria-expanded
            onClick={() => setFolded(tab.id, true)}
          />
        }
      />
      <div className="min-h-0 flex-1">{children}</div>
      <HybridStatus sessionId={sessionId} />
    </aside>
  );
}

/** The title strip of a hybrid pane: icon, name, the fold button. */
function PaneHeader({
  icon,
  title,
  toggle,
}: {
  icon: ReactNode;
  title: string;
  toggle: ReactNode;
}) {
  return (
    <div className="flex h-(--h-sm) shrink-0 items-center gap-2 border-b border-border pr-1 pl-(--pad-x) text-caption text-muted-foreground">
      <span className="flex shrink-0 items-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      {toggle}
    </div>
  );
}

/**
 * The server's files under the terminal (when the module column shows
 * something else): resizable from its top edge, collapsible to its header.
 */
export function HybridFiles({ tab, children }: { tab: TerminalTab; children: ReactNode }) {
  const setServerView = useLayout((s) => s.setServerView);
  const closed = tab.server?.filesClosed === true;
  const height = clampFiles(tab.server?.filesHeight ?? FILES_DEFAULT);
  const [dragging, setDragging] = useState<number | null>(null);
  const shown = dragging ?? height;
  const commit = (px: number) => setServerView(tab.id, { filesHeight: clampFiles(px) });
  const toggle = () => setServerView(tab.id, { filesClosed: !closed });
  return (
    <section
      aria-label={t('perf.hybrid.files')}
      className="relative flex shrink-0 flex-col border-t border-border bg-card"
      style={closed ? undefined : { height: shown }}
    >
      {!closed && (
        <EdgeHandle
          axis="y"
          label={t('perf.hybrid.filesResize')}
          value={shown}
          min={FILES_MIN}
          max={FILES_MAX}
          onKeyResize={commit}
          onReset={() => commit(FILES_DEFAULT)}
          onPointerDown={(e) => {
            let last = height;
            dragHandle(
              e,
              'y',
              (dy) => {
                last = clampFiles(height - dy);
                setDragging(last);
              },
              () => {
                setDragging(null);
                commit(last);
              },
            );
          }}
        />
      )}
      <PaneHeader
        icon={<FolderTree aria-hidden className="size-(--icon)" />}
        title={t('section.files')}
        toggle={
          <IconButton
            label={closed ? t('perf.hybrid.showFiles') : t('perf.hybrid.hideFiles')}
            icon={closed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            aria-expanded={!closed}
            onClick={toggle}
          />
        }
      />
      {!closed && <div className="min-h-0 flex-1">{children}</div>}
    </section>
  );
}

/**
 * The server's state under the module column: the status bar's numbers
 * (the same probe, no extra command), for when the status bar is hidden
 * (View → Строка состояния; off by default on macOS).
 */
export function HybridStatus({ sessionId }: { sessionId: string }) {
  const barShown = useStatusBar((s) => s.visible);
  const m = useMetrics((s) => s.bySession[sessionId]);
  const now = useNow();
  if (barShown) return null;
  const sample = freshSample(m, now);
  return (
    <div
      role="status"
      aria-label={t('perf.hybrid.status')}
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border px-2 py-1 text-xs tabular-nums"
    >
      {sample === null ? (
        <span className="text-muted-foreground">{t('perf.hybrid.noData')}</span>
      ) : (
        CHIP_IDS.map((chip) => {
          const v = chipView(chip, sample, m?.info ?? null, m?.raw?.disk?.mount);
          return (
            <span key={chip} title={v.tip} className="whitespace-nowrap">
              {v.label && <span className="text-muted-foreground">{v.label} </span>}
              <span className={cn(TONE_CLASS[v.tone])}>{v.value}</span>
            </span>
          );
        })
      )}
    </div>
  );
}
