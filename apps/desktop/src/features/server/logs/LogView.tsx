import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDownToLine, X } from 'lucide-react';

import { Button, IconButton } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { splitMatches, type UiLine } from './buffer';
import {
  clockTime,
  findJson,
  isStackLine,
  JSON_CLASS,
  LEVEL_CLASS,
  LEVEL_LABEL,
  LEVEL_ROW,
  tokenizeJson,
} from './format';
import { lineOffsets, visualRows, windowOf } from './layout';

/** Row height when the layout is unknown (jsdom): one line of `text-mono leading-5`. */
const FALLBACK_ROW_H = 20;
/** Character width when it cannot be measured (jsdom), px. */
const FALLBACK_CHAR_W = 7;
const OVERSCAN = 30;

/** Where each log tab was scrolled to, so switching tabs and back keeps the place. */
interface ScrollMemo {
  top: number;
  stick: boolean;
  /** Key of the last line seen before the user scrolled away from the end. */
  seenKey: string | null;
}
const scrollMemo = new Map<string, ScrollMemo>();

/** Forget a closed tab's scroll position. */
export function forgetLogScroll(key: string) {
  scrollMemo.delete(key);
}

/** Lines after the one with `key` (from the end; null when it is gone). */
function linesAfter(lines: readonly UiLine[], key: string | null): number | null {
  if (key === null) return null;
  for (let i = lines.length - 1; i >= 0; i--)
    if (lines[i]!.key === key) return lines.length - 1 - i;
  return null;
}

/**
 * The lines of a tab, virtualized (ТЗ §12, §29; UI v3 §21): only the rows in view are
 * in the DOM, so 50 000 lines scroll like 50. Long lines are cut with «…» or, with
 * `wrap`, wrapped — each line then takes as many rows as its text needs (monospace:
 * counted from the text column's width, no per-row measuring). Follows the end while
 * the user is at the bottom; scrolling up stops it and a «new lines» button jumps
 * back. The scroll position is kept per `scrollKey` (the tab) across tab switches.
 */
export function LogView({
  lines,
  matcher,
  sourceTitles,
  selected,
  onSelect,
  wrap = false,
  scrollKey,
}: {
  lines: readonly UiLine[];
  matcher: RegExp | null;
  /** Titles by source index, when the tab merges several (shown per line). */
  sourceTitles: readonly string[] | null;
  selected: string | null;
  onSelect: (key: string) => void;
  /** Wrap long lines instead of cutting them. */
  wrap?: boolean;
  /** Remembers the scroll position under this key (the tab id). */
  scrollKey?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const charProbe = useRef<HTMLSpanElement>(null);
  const memo = scrollKey ? scrollMemo.get(scrollKey) : undefined;
  const [top, setTop] = useState(memo?.top ?? 0);
  const [height, setHeight] = useState(600);
  const [stick, setStick] = useState(memo?.stick ?? true);
  const [seenKey, setSeenKey] = useState<string | null>(memo?.seenKey ?? null);
  const [rowH, setRowH] = useState(FALLBACK_ROW_H);
  const [cols, setCols] = useState(0);
  const restored = useRef(false);
  const multi = sourceTitles !== null;

  // The viewport, the row height (the line height of the list's font: it follows the
  // OS type scale) and — for wrapping — how many characters fit in the text column.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setHeight(el.clientHeight || 600);
      const lh = parseFloat(getComputedStyle(el).lineHeight);
      if (Number.isFinite(lh) && lh >= 12) setRowH(lh);
      const cw = (charProbe.current?.getBoundingClientRect().width ?? 0) / 10;
      const w = probe.current?.clientWidth ?? 0;
      setCols(w > 0 ? Math.max(8, Math.floor(w / (cw > 0 ? cw : FALLBACK_CHAR_W))) : 0);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [multi]);

  const offsets = useMemo(
    () => lineOffsets(lines, wrap && cols > 0 ? (l) => visualRows(l.text, cols) : null),
    [lines, wrap, cols],
  );
  const totalRows = offsets[lines.length] ?? lines.length;

  const remember = (patch: Partial<ScrollMemo>) => {
    if (!scrollKey) return;
    const cur = scrollMemo.get(scrollKey) ?? { top: 0, stick: true, seenKey: null };
    scrollMemo.set(scrollKey, { ...cur, ...patch });
  };

  // Back to this tab: where the user left it (once, after the first layout).
  useLayoutEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const el = ref.current;
    if (!el || !memo || memo.stick) return;
    el.scrollTop = memo.top;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, []);

  // New lines while at the bottom: stay at the bottom.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick) el.scrollTop = el.scrollHeight;
  }, [lines, stick, totalRows, rowH]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    setTop(el.scrollTop);
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < rowH * 2;
    if (atEnd !== stick) {
      setStick(atEnd);
      const key = atEnd ? null : (lines[lines.length - 1]?.key ?? null);
      setSeenKey(key);
      remember({ top: el.scrollTop, stick: atEnd, seenKey: key });
    } else remember({ top: el.scrollTop });
  };

  const toEnd = () => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
    setStick(true);
    setSeenKey(null);
    remember({ stick: true, seenKey: null });
  };

  // Keyboard: Home/End jump, the rest is the browser's scrolling.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'End') {
        el.scrollTop = el.scrollHeight;
        e.preventDefault();
      } else if (e.key === 'Home') {
        el.scrollTop = 0;
        e.preventDefault();
      }
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, []);

  const { first, last } = windowOf(offsets, lines.length, top / rowH, height / rowH, OVERSCAN);
  const rows: ReactNode[] = [];
  for (let i = first; i < last; i++) {
    const l = lines[i]!;
    rows.push(
      <Row
        key={l.key}
        line={l}
        y={offsets[i]! * rowH}
        h={(offsets[i + 1]! - offsets[i]!) * rowH}
        wrap={wrap}
        matcher={matcher}
        source={sourceTitles ? (sourceTitles[l.src] ?? null) : null}
        selected={l.key === selected}
        onSelect={onSelect}
      />,
    );
  }
  const fresh = stick ? 0 : linesAfter(lines, seenKey);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={ref}
        role="log"
        aria-live="off"
        aria-label={t('logs.lines')}
        tabIndex={0}
        onScroll={onScroll}
        // One scroll bar, vertical: a long line is cut with «…» or wrapped, never scrolled
        // sideways (rows span the viewport, so nothing is wider than it).
        className="absolute inset-0 overflow-x-hidden overflow-y-auto font-mono text-mono leading-5 focus-visible:outline-none"
      >
        {/* Measuring: a row's text column (for wrapping) and the width of 10 characters. */}
        <div
          aria-hidden
          className="invisible absolute top-0 right-0 left-0 flex h-0 gap-2 px-(--pad-x)"
        >
          <span className="w-[12ch] shrink-0" />
          <span className="w-11 shrink-0" />
          {sourceTitles && <span className="w-40 shrink-0" />}
          <span ref={probe} className="min-w-0 flex-1" />
          <span ref={charProbe} className="absolute whitespace-pre">
            0000000000
          </span>
        </div>
        <div style={{ height: totalRows * rowH, position: 'relative', minWidth: '100%' }}>
          {rows}
        </div>
      </div>
      {!stick && lines.length > 0 && (
        <Button
          variant="primary"
          className="absolute right-4 bottom-3 shadow-md"
          icon={<ArrowDownToLine size={16} />}
          onClick={toEnd}
        >
          {fresh ? t('ui3.system.logs.newLines', { n: fresh }) : t('logs.toEnd')}
        </Button>
      )}
    </div>
  );
}

const Row = memo(function Row({
  line: l,
  y,
  h,
  wrap,
  matcher,
  source,
  selected,
  onSelect,
}: {
  line: UiLine;
  y: number;
  h: number;
  wrap: boolean;
  matcher: RegExp | null;
  source: string | null;
  selected: boolean;
  onSelect: (key: string) => void;
}) {
  const stack = !l.note && isStackLine(l.text);
  const who = [source, l.source].filter(Boolean).join(' · ');
  return (
    <div
      onClick={() => onSelect(l.key)}
      style={{ top: y, height: h }}
      className={cn(
        'absolute right-0 left-0 flex cursor-default gap-2 overflow-hidden px-(--pad-x) hover:bg-accent',
        wrap ? 'items-start' : 'items-center whitespace-pre',
        l.level && LEVEL_ROW[l.level],
        selected && 'bg-selection hover:bg-selection',
        l.note && 'text-muted-foreground italic',
      )}
    >
      <span className="w-[12ch] shrink-0 whitespace-pre text-muted-foreground tabular-nums">
        {l.ts !== null ? clockTime(l.ts) : ''}
      </span>
      <span
        className={cn(
          'w-11 shrink-0 text-center whitespace-pre',
          l.level ? LEVEL_CLASS[l.level] : '',
        )}
      >
        {l.level ? LEVEL_LABEL[l.level] : ''}
      </span>
      {who && (
        <span
          className={cn(
            'shrink-0 truncate whitespace-pre text-muted-foreground',
            wrap ? 'w-40' : 'max-w-48',
          )}
          title={who}
        >
          {who}
        </span>
      )}
      <span
        className={cn(
          'min-w-0 flex-1',
          wrap ? 'break-all whitespace-pre-wrap' : 'overflow-hidden text-ellipsis',
          stack && 'pl-4 text-muted-foreground',
          l.err && !l.level && 'text-warning',
        )}
        title={wrap || l.text.length > 200 ? undefined : l.text}
      >
        <LineText text={l.text} matcher={matcher} />
        {l.truncated && <span className="text-muted-foreground"> …</span>}
      </span>
    </div>
  );
});

/** The text with search hits marked, and JSON coloured when the line carries some. */
function LineText({ text, matcher }: { text: string; matcher: RegExp | null }) {
  if (matcher) {
    return (
      <>
        {splitMatches(text, matcher).map((p, i) =>
          p.hit ? (
            <mark key={i} className="rounded-sm bg-warning/40 text-foreground">
              {p.text}
            </mark>
          ) : (
            <span key={i}>{p.text}</span>
          ),
        )}
      </>
    );
  }
  const json = text.length < 4000 ? findJson(text) : null;
  if (!json) return <>{text}</>;
  return (
    <>
      {json.prefix}
      {tokenizeJson(text.slice(json.prefix.length)).map((tk, i) => (
        <span key={i} className={JSON_CLASS[tk.kind]}>
          {tk.text}
        </span>
      ))}
    </>
  );
}

/** The selected line in full: JSON pretty-printed, the stack trace after it. */
export function LineDetails({
  line,
  stack,
  source,
  onClose,
}: {
  line: UiLine;
  stack: readonly UiLine[];
  source: string | null;
  onClose: () => void;
}) {
  const json = findJson(line.text);
  const pretty = json ? JSON.stringify(json.value, null, 2) : null;
  return (
    <section
      aria-label={t('logs.details')}
      className="flex max-h-[40%] min-h-24 shrink-0 flex-col border-t border-border bg-card"
    >
      <div className="flex h-(--h-md) shrink-0 items-center gap-3 border-b border-border pr-1 pl-(--pad-x) text-caption text-muted-foreground">
        <span>{line.ts !== null ? new Date(line.ts).toLocaleString() : t('logs.noTime')}</span>
        {line.level && <span className={LEVEL_CLASS[line.level]}>{LEVEL_LABEL[line.level]}</span>}
        {(source || line.source) && (
          <span className="truncate">{[source, line.source].filter(Boolean).join(' · ')}</span>
        )}
        {line.err && <span>stderr</span>}
        {line.truncated && <span>{t('logs.truncated')}</span>}
        <ControlSizeProvider size="sm">
          <IconButton
            className="ml-auto"
            label={t('editor.close')}
            icon={<X className="size-(--icon-sm)" />}
            onClick={onClose}
          />
        </ControlSizeProvider>
      </div>
      <pre className="min-h-0 flex-1 overflow-auto px-(--pad-x) py-2 font-mono text-mono whitespace-pre-wrap select-text">
        {json && json.prefix.trim() && <div>{json.prefix}</div>}
        {pretty ? (
          tokenizeJson(pretty).map((tk, i) => (
            <span key={i} className={JSON_CLASS[tk.kind]}>
              {tk.text}
            </span>
          ))
        ) : (
          <span>{line.text}</span>
        )}
        {stack.length > 0 && (
          <div className="mt-2 border-l-2 border-destructive/40 pl-3 text-muted-foreground">
            {stack.map((s) => (
              <div key={s.key}>{s.text}</div>
            ))}
          </div>
        )}
      </pre>
    </section>
  );
}
