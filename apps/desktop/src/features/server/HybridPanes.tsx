import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, FolderTree } from 'lucide-react';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { useLayout } from '../../stores/layout';
import { useStatusBar } from '../../layouts/statusBarStore';
import { CHIP_IDS, chipView, TONE_CLASS } from '../metrics/chips';
import { freshSample, useMetrics } from '../metrics/store';
import { useNow } from '../metrics/summary';
import type { TerminalTab } from '../workspace/layout';
import { clampHybrid, HYBRID_MAX, HYBRID_MIN, useHybridWidth } from './hybrid';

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

/** Drags a handle: `onMove(delta px)` live, `onDone()` once released. */
function dragHandle(
  e: React.PointerEvent<HTMLDivElement>,
  axis: 'x' | 'y',
  onMove: (delta: number) => void,
  onDone: () => void,
) {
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
 * The module column on the right: resizable; its width is the tab's own,
 * else the last width used in any tab.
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
  const setServerView = useLayout((s) => s.setServerView);
  const saved = tab.server?.sideWidth;
  const width = saved ? clampHybrid(saved) : lastUsed;
  const [dragging, setDragging] = useState<number | null>(null);
  const shown = dragging ?? width;
  const commit = (px: number) => {
    const w = clampHybrid(px);
    setServerView(tab.id, { sideWidth: w });
    setLastUsed(w);
  };
  return (
    <aside
      className="relative flex min-h-0 shrink-0 flex-col border-l border-border bg-card"
      style={{ width: shown }}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('hybrid.resize')}
        aria-valuemin={HYBRID_MIN}
        aria-valuemax={HYBRID_MAX}
        aria-valuenow={shown}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/40 focus-visible:outline-none"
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
        onKeyDown={(e) => {
          const step = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
          if (!step) return;
          e.preventDefault();
          commit(width + step);
        }}
      />
      <div className="min-h-0 flex-1">{children}</div>
      <HybridStatus sessionId={sessionId} />
    </aside>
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
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={t('perf.hybrid.filesResize')}
          aria-valuemin={FILES_MIN}
          aria-valuemax={FILES_MAX}
          aria-valuenow={shown}
          className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize hover:bg-primary/40 focus-visible:bg-primary/40 focus-visible:outline-none"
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
          onKeyDown={(e) => {
            const step = e.key === 'ArrowUp' ? 24 : e.key === 'ArrowDown' ? -24 : 0;
            if (!step) return;
            e.preventDefault();
            commit(height + step);
          }}
        />
      )}
      <div className="flex h-(--h-sm) shrink-0 items-center gap-2 border-b border-border px-2 text-xs text-muted-foreground">
        <FolderTree size={14} aria-hidden />
        <span className="flex-1">{t('section.files')}</span>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!closed}
          aria-label={closed ? t('perf.hybrid.showFiles') : t('perf.hybrid.hideFiles')}
          title={closed ? t('perf.hybrid.showFiles') : t('perf.hybrid.hideFiles')}
          className="grid size-6 place-items-center rounded-sm hover:bg-muted hover:text-foreground"
        >
          {closed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>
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
