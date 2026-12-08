import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import {
  Cpu,
  EthernetPort,
  Gauge,
  HardDrive,
  MemoryStick,
  Timer,
  type LucideIcon,
} from 'lucide-react';

import { useContextMenu, type CtxItem } from '../../app/contextMenu';
import { useStatusBar } from '../../layouts/statusBarStore';
import { cn } from '../../shared/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '../../shared/ui/popover';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../../shared/ui/tooltip';
import {
  CHIP_IDS,
  CHIP_NAMES,
  chipView,
  fitChips,
  PINNED_CHIPS,
  TONE_CLASS,
  type ChipId,
  type ChipView,
} from './chips';
import { ago, isStale } from './format';
import { MetricPanel } from './MetricPopover';
import { latest, useMetrics } from './store';
import { Sparkline, SPARK_SLOTS } from './Sparkline';
import { useNow } from './summary';
import type { ThresholdId, Thresholds } from './thresholds';
import { useThresholds } from './useThresholds';
import './metrics.css';

/** One minimal 16 px glyph per metric: the chip, its tooltip and the details menu. */
export const CHIP_ICONS: Record<ChipId, LucideIcon> = {
  cpu: Cpu,
  ram: MemoryStick,
  disk: HardDrive,
  load: Gauge,
  net: EthernetPort,
  uptime: Timer,
};

/**
 * The short name before a chip's value (ТЗ §9: icons are not left alone).
 * Technical abbreviations, the same in every language.
 */
export const CHIP_SHORT: Record<ChipId, string> = {
  cpu: 'CPU',
  ram: 'RAM',
  disk: 'Disk',
  load: 'Load',
  net: 'Net',
  uptime: 'Up',
};

/**
 * The narrowest a chip's value (or each piece of it) is drawn, in `ch` of
 * tabular digits: «100%», «12.34», «↓ 999 КБ/с», «23 ч 59 мин». Together with
 * the widest width seen this session (`sticky`), a new number never moves the
 * chips beside it.
 */
const VALUE_MIN: Record<ChipId, string> = {
  cpu: '4.5ch',
  ram: '4.5ch',
  disk: '4.5ch',
  load: '4.5ch',
  net: '9ch',
  uptime: '9ch',
};

/** One chip's box; the measuring copies use it too, so widths match. */
const CHIP_BOX =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 whitespace-nowrap tabular-nums';

/** Metrics whose colour follows a user threshold. */
const THRESHOLD_OF: Partial<Record<ChipId, ThresholdId>> = {
  cpu: 'cpu',
  ram: 'ram',
  disk: 'disk',
  load: 'load',
};

/** «Внимание от 70%, критично выше 90%» for a metric with a threshold. */
export function thresholdText(id: ChipId, th: Thresholds): string | null {
  const t = THRESHOLD_OF[id];
  if (!t) return null;
  const { warn, crit } = th[t];
  const unit = id === 'load' ? '% от числа CPU' : '%';
  return `Внимание от ${warn}${unit}, критично выше ${crit}${unit}`;
}

/** Whatever shrinks inside a side zone (a long `user@host`): marked with `data-truncate`. */
function naturalWidth(el: HTMLElement | null): number {
  if (!el) return 0;
  let w = el.scrollWidth;
  el.querySelectorAll<HTMLElement>('[data-truncate]').forEach((t) => {
    w += t.scrollWidth - t.clientWidth;
  });
  return w;
}

/**
 * Room for the chips with the centre kept in the middle of the bar: the
 * three-zone grid gives both sides the same width, so the wider side's
 * content decides (`1fr auto 1fr`).
 */
function centreRoom(
  bar: HTMLElement,
  left: HTMLElement | null,
  right: HTMLElement | null,
  group: HTMLElement | null,
): number {
  const cs = getComputedStyle(bar);
  const inner =
    bar.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const gap = parseFloat(cs.columnGap) || 0;
  // What the centre cell holds beside the chips: the separators at its edges.
  const cell = group?.parentElement;
  const beside = cell && group ? Math.max(0, cell.offsetWidth - group.offsetWidth) : 0;
  return inner - 2 * gap - 2 * Math.max(naturalWidth(left), naturalWidth(right)) - beside;
}

/** Widest width (px) seen per value piece, `cpu`, `net:0`, `net:1` … */
type Sticky = Record<string, number>;

/**
 * The centre of the status bar for a connected SSH session (task §7): CPU
 * with its sparkline, RAM, Disk, Load 1m, Net ↓↑, Uptime — the ones the user
 * keeps on (right click: the list), each an icon and its value, coloured by
 * the user's thresholds (Настройки → Мониторинг). Hover — what the number is
 * made of and the thresholds; click — the last 15 minutes and the busiest
 * processes above the bar. When the bar is too narrow, chips go from the
 * right into the bar's details menu (`onHidden`); CPU and RAM always stay.
 *
 * Fitting: every enabled chip is also rendered into an invisible row, so each
 * width is known even for the hidden ones; a ResizeObserver on the bar, its
 * side zones and that row re-fits on the next frame (no layout read/write in
 * one pass, no observer loop). The same pass keeps every value at the widest
 * width it has had, so numbers change in place.
 */
export function StatusChips({
  sessionId,
  bar,
  left,
  right,
  onHidden,
}: {
  sessionId: string;
  /** The status bar and the content of its side zones. */
  bar: RefObject<HTMLElement | null>;
  left: RefObject<HTMLElement | null>;
  right: RefObject<HTMLElement | null>;
  /** The enabled chips that did not fit, in display order. */
  onHidden?: (ids: ChipId[]) => void;
}) {
  const enabled = useStatusBar((s) => s.chips);
  const th = useThresholds();
  const m = useMetrics((s) => s.bySession[sessionId]);
  // Mounted per session (the bar keys it): a sample already old when this
  // tab came forward is not shown — «—» until this server's next one arrives,
  // so a tab switch never presents old numbers. One going stale while shown
  // (a hung probe) stays, dimmed, with its age.
  const [since] = useState(() => Date.now());
  const last = m?.failed ? null : latest(m);
  const sample = last && (last.at >= since || !isStale(last.at, since)) ? last : null;
  const now = useNow();
  // The probe stopped answering (a hung channel): the last numbers stay, dimmed, with their age.
  const stale = sample !== null && isStale(sample.at, now);
  const age = stale ? ago(sample.at, now) : null;
  const views = enabled.map((id) => {
    const v = chipView(id, sample, m?.info ?? null, m?.raw?.disk?.mount, th);
    return age ? { ...v, tip: `${v.tip} · данные ${age}` } : v;
  });
  const spark = (m?.samples ?? []).slice(-SPARK_SLOTS).map((s) => s.cpu);

  const measure = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(CHIP_IDS.length);
  const [sticky, setSticky] = useState<Sticky>({});
  const [open, setOpen] = useState<ChipId | null>(null);

  useEffect(() => {
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const row = measure.current;
        if (!bar.current || !row || bar.current.clientWidth === 0) return;
        const room = centreRoom(bar.current, left.current, right.current, group.current);
        const widths = Array.from(row.children, (c) => (c as HTMLElement).offsetWidth);
        const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
        setCount((prev) => fitChips(widths, gap, room, prev));
        // Values only ever widen: a shorter number keeps the space of the longest.
        const seen: Sticky = {};
        row.querySelectorAll<HTMLElement>('[data-w]').forEach((el) => {
          seen[el.dataset.w!] = el.offsetWidth;
        });
        setSticky((prev) => {
          let next: Sticky | null = null;
          for (const [k, w] of Object.entries(seen)) {
            if (w > (prev[k] ?? 0)) (next ??= { ...prev })[k] = w;
          }
          return next ?? prev;
        });
      });
    };
    fit();
    // No ResizeObserver (jsdom in tests): every chip stays.
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(frame);
    const observer = new ResizeObserver(fit);
    const watched = [
      bar.current,
      left.current,
      right.current,
      measure.current,
      // A shrinking `user@host` keeps its zone's box: watch the label itself.
      ...(left.current?.querySelectorAll('[data-truncate]') ?? []),
    ];
    for (const el of watched) if (el) observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [bar, left, right]);

  const shownCount = Math.max(count, PINNED_CHIPS.size);
  const shown = views.slice(0, shownCount);
  const hiddenKey = enabled.slice(shownCount).join(',');
  useEffect(() => {
    onHidden?.(hiddenKey ? (hiddenKey.split(',') as ChipId[]) : []);
  }, [hiddenKey, onHidden]);
  // Unmounted (another tab, disconnected): nothing is hidden any more.
  useEffect(() => () => onHidden?.([]), [onHidden]);
  // A chip pushed out by a narrower window takes its popover with it.
  const openId = open && shown.some((v) => v.id === open) ? open : null;

  const menu = useContextMenu((): CtxItem[] => {
    const on = useStatusBar.getState().chips;
    return CHIP_IDS.map((id) => ({
      label: CHIP_NAMES[id],
      checked: on.includes(id),
      // CPU and RAM are the bar's minimum: shown checked, not switchable.
      enabled: !PINNED_CHIPS.has(id),
      action: () => useStatusBar.getState().toggleChip(id),
    }));
  });

  return (
    <TooltipProvider delayDuration={300}>
      <div
        ref={group}
        role="group"
        aria-label={age ? `Показатели сервера, данные ${age}` : 'Показатели сервера'}
        data-stale={stale || undefined}
        className={cn('relative flex items-center gap-1.5', stale && 'opacity-60')}
        {...menu}
      >
        {shown.map((v) => (
          <Chip
            key={v.id}
            view={v}
            sessionId={sessionId}
            spark={v.id === 'cpu' ? spark : null}
            sticky={sticky}
            limits={thresholdText(v.id, th)}
            age={age}
            open={openId === v.id}
            onOpenChange={(o) => setOpen(o ? v.id : null)}
          />
        ))}
        <div
          aria-hidden
          className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden"
        >
          <div ref={measure} className="flex w-max items-center gap-1.5">
            {views.map((v) => (
              <span key={v.id} className={CHIP_BOX}>
                <ChipBody view={v} spark={v.id === 'cpu' ? spark : null} sticky={sticky} measure />
              </span>
            ))}
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}

/** The width a value piece keeps: its floor in `ch`, or the widest it has been. */
function pieceStyle(id: ChipId, key: string, sticky: Sticky): CSSProperties {
  const px = sticky[key];
  return { minWidth: px ? `max(${VALUE_MIN[id]}, ${px}px)` : VALUE_MIN[id] };
}

export function ChipBody({
  view,
  spark,
  sticky = {},
  measure = false,
}: {
  view: ChipView;
  spark: (number | null)[] | null;
  sticky?: Sticky;
  /** The invisible copy the fitting reads: its pieces carry their keys. */
  measure?: boolean;
}) {
  const Icon = CHIP_ICONS[view.id];
  const pieces = view.parts ?? [view.value];
  return (
    <>
      <Icon
        aria-hidden
        className="size-(--icon) shrink-0 text-muted-foreground"
        strokeWidth={1.75}
      />
      <span className="text-muted-foreground">{CHIP_SHORT[view.id]}</span>
      {pieces.map((text, i) => {
        const key = view.parts ? `${view.id}:${i}` : view.id;
        return (
          <span
            key={key}
            data-w={measure ? key : undefined}
            style={pieceStyle(view.id, key, sticky)}
            className={cn('inline-block text-[13px] font-medium', TONE_CLASS[view.tone])}
          >
            {text}
          </span>
        );
      })}
      {spark && <Sparkline values={spark} className={TONE_CLASS[view.tone]} />}
    </>
  );
}

function Chip({
  view,
  sessionId,
  spark,
  sticky,
  limits,
  age,
  open,
  onOpenChange,
}: {
  view: ChipView;
  sessionId: string;
  spark: (number | null)[] | null;
  sticky: Sticky;
  /** The thresholds in words, for metrics that have them. */
  limits: string | null;
  /** How old the numbers are when they are not current. */
  age: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // The tooltip steps aside while the chip's own panel is open above it.
  const [tip, setTip] = useState(false);
  const crit = view.tone === 'crit';
  const Icon = CHIP_ICONS[view.id];
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip open={tip && !open} onOpenChange={setTip}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={`${CHIP_NAMES[view.id]}: ${view.tip}`}
              data-level={view.tone}
              className={cn(
                'metric-chip transition-colors',
                CHIP_BOX,
                crit ? 'bg-destructive/10 hover:bg-destructive/20' : 'hover:bg-muted',
                open && !crit && 'bg-muted',
              )}
            >
              <ChipBody view={view} spark={spark} sticky={sticky} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-72 px-3 py-2 tabular-nums">
          <span className="flex items-center gap-2 font-medium">
            <Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
            {CHIP_NAMES[view.id]}
            <span className="ml-auto pl-3">{view.value}</span>
          </span>
          {view.detail && <span className="mt-1 block opacity-80">{view.detail}</span>}
          {limits && <span className="mt-1 block opacity-80">{limits}</span>}
          {age && <span className="mt-1 block opacity-80">Данные {age}</span>}
          <span className="mt-1 block opacity-60">Клик — график и процессы</span>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={6}
        aria-label={`${CHIP_NAMES[view.id]}: подробности`}
        className="w-100 p-3"
      >
        <MetricPanel id={view.id} sessionId={sessionId} />
      </PopoverContent>
    </Popover>
  );
}
