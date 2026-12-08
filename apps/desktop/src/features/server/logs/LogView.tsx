import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDownToLine } from 'lucide-react';

import { Button } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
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

/** Row height, px (one line of `text-xs leading-5`). */
export const ROW_H = 20;
const OVERSCAN = 30;

/**
 * The lines of a tab, virtualized (ТЗ §12, §29): only the rows in view are in
 * the DOM, so 50 000 lines scroll like 50. Follows the end while the user is
 * at the bottom (auto-scroll); scrolling up stops it, «К концу» resumes.
 */
export function LogView({
  lines,
  matcher,
  sourceTitles,
  selected,
  onSelect,
}: {
  lines: readonly UiLine[];
  matcher: RegExp | null;
  /** Titles by source index, when the tab merges several (shown per line). */
  sourceTitles: readonly string[] | null;
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [stick, setStick] = useState(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // New lines while at the bottom: stay at the bottom.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick) el.scrollTop = el.scrollHeight;
  }, [lines, stick]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    setTop(el.scrollTop);
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H * 2;
    if (atEnd !== stick) setStick(atEnd);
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

  const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const last = Math.min(lines.length, Math.ceil((top + height) / ROW_H) + OVERSCAN);
  const rows: ReactNode[] = [];
  for (let i = first; i < last; i++) {
    const l = lines[i]!;
    rows.push(
      <Row
        key={l.key}
        line={l}
        y={i * ROW_H}
        matcher={matcher}
        source={sourceTitles ? (sourceTitles[l.src] ?? null) : null}
        selected={l.key === selected}
        onSelect={onSelect}
      />,
    );
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={ref}
        role="log"
        aria-live="off"
        aria-label={t('logs.lines')}
        tabIndex={0}
        onScroll={onScroll}
        className="absolute inset-0 overflow-auto font-mono text-xs leading-5 focus-visible:outline-none"
      >
        <div style={{ height: lines.length * ROW_H, position: 'relative', minWidth: '100%' }}>
          {rows}
        </div>
      </div>
      {!stick && lines.length > 0 && (
        <Button
          size="sm"
          variant="primary"
          className="absolute right-4 bottom-3 shadow-md"
          icon={<ArrowDownToLine size={16} />}
          onClick={() => {
            const el = ref.current;
            if (el) el.scrollTop = el.scrollHeight;
            setStick(true);
          }}
        >
          {t('logs.toEnd')}
        </Button>
      )}
    </div>
  );
}

const Row = memo(function Row({
  line: l,
  y,
  matcher,
  source,
  selected,
  onSelect,
}: {
  line: UiLine;
  y: number;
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
      style={{ top: y, height: ROW_H }}
      className={cn(
        'absolute right-0 left-0 flex cursor-default items-center gap-2 px-3 whitespace-pre hover:bg-muted/60',
        l.level && LEVEL_ROW[l.level],
        selected && 'bg-primary/10 hover:bg-primary/15',
        l.note && 'text-muted-foreground italic',
      )}
    >
      <span className="w-[84px] shrink-0 text-muted-foreground tabular-nums">
        {l.ts !== null ? clockTime(l.ts) : ''}
      </span>
      <span className={cn('w-11 shrink-0 text-center', l.level && LEVEL_CLASS[l.level])}>
        {l.level ? LEVEL_LABEL[l.level] : ''}
      </span>
      {who && (
        <span className="max-w-48 shrink-0 truncate text-muted-foreground" title={who}>
          {who}
        </span>
      )}
      <span
        className={cn(
          'min-w-0 flex-1 overflow-hidden text-ellipsis',
          stack && 'pl-4 text-muted-foreground',
          l.err && !l.level && 'text-warning-foreground dark:text-warning',
        )}
        title={l.text.length > 200 ? undefined : l.text}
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
      <div className="flex items-center gap-3 border-b border-border px-3 py-1 text-caption text-muted-foreground">
        <span>{line.ts !== null ? new Date(line.ts).toLocaleString() : t('logs.noTime')}</span>
        {line.level && <span className={LEVEL_CLASS[line.level]}>{LEVEL_LABEL[line.level]}</span>}
        {(source || line.source) && (
          <span>{[source, line.source].filter(Boolean).join(' · ')}</span>
        )}
        {line.err && <span>stderr</span>}
        {line.truncated && <span>{t('logs.truncated')}</span>}
        <button
          type="button"
          className="ml-auto hover:text-foreground"
          onClick={onClose}
          aria-label={t('editor.close')}
        >
          ✕
        </button>
      </div>
      <pre className="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-xs whitespace-pre-wrap select-text">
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
