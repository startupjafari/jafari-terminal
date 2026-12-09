import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CaseSensitive, Regex, WholeWord, X } from 'lucide-react';
import type { ISearchOptions } from '@xterm/addon-search';

import { IconButton } from '../../components/Button';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { useUi } from '../../stores/ui';
import { getTerm } from './registry';
import { regexProblem } from './safeRegex';

const DECORATIONS: ISearchOptions['decorations'] = {
  matchBackground: '#a1620755',
  matchOverviewRuler: '#d97706',
  activeMatchBackground: '#f59e0bcc',
  activeMatchColorOverviewRuler: '#f59e0b',
};

/**
 * Find in the scrollback of one terminal (Ctrl+F). Sits in the terminal's top-right
 * corner on the content padding; one 32 px row of row-sized controls
 * (`--h-control-row`, ControlSizeProvider), 16 px icons — a compact overlay that
 * hides as little output as it can.
 */
export function SearchBar({ sessionId }: { sessionId: string }) {
  const close = () => {
    getTerm(sessionId)?.search.clearDecorations();
    useUi.getState().setSearch(null);
    getTerm(sessionId)?.term.focus();
  };
  const [query, setQuery] = useState('');
  const [opts, setOpts] = useState({ caseSensitive: false, wholeWord: false, regex: false });
  const [result, setResult] = useState<{ index: number; count: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const problem = opts.regex && query ? regexProblem(query) : null;

  useEffect(() => {
    // Next frame: a closing dialog (palette) restores focus to the terminal
    // first; take it back after that.
    const raf = requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    const h = getTerm(sessionId);
    if (!h) return () => cancelAnimationFrame(raf);
    const sub = h.search.onDidChangeResults((r) =>
      setResult({ index: r.resultIndex, count: r.resultCount }),
    );
    return () => {
      cancelAnimationFrame(raf);
      sub.dispose();
    };
  }, [sessionId]);

  type Opts = typeof opts;
  const find = (dir: 'next' | 'prev', incremental = false, q = query, o: Opts = opts) => {
    const h = getTerm(sessionId);
    if (!h) return;
    if (!q || (o.regex && regexProblem(q))) {
      h.search.clearDecorations();
      setResult(null);
      return;
    }
    const so: ISearchOptions = { ...o, incremental, decorations: DECORATIONS };
    const found = dir === 'next' ? h.search.findNext(q, so) : h.search.findPrevious(q, so);
    if (!found) setResult({ index: -1, count: 0 });
  };

  const toggle = (k: keyof typeof opts, label: string, icon: React.ReactNode) => (
    <IconButton
      label={label}
      icon={icon}
      pressed={opts[k]}
      className="rounded-sm"
      onClick={() => {
        const next = { ...opts, [k]: !opts[k] };
        setOpts(next);
        find('next', true, query, next);
      }}
    />
  );

  return (
    <div
      role="search"
      aria-label="Поиск в терминале"
      // The frame is an inset ring, not a border: it takes no room, so the row is
      // exactly the bar height. Controls are 4 px in: radius 8 − 4 = 4 (rounded-sm).
      // A narrow split pane: the field gives way, the bar never spills into
      // the neighbouring pane.
      className="absolute top-(--s-2) right-(--pad-x) z-10 flex max-w-[calc(100%-var(--pad-x)*2)] flex-col rounded-(--radius-surface) bg-popover shadow-float ring-1 ring-border ring-inset"
    >
      <ControlSizeProvider size="sm">
        <div className="flex h-(--h-md) min-w-0 items-center gap-1 px-1">
          <input
            ref={input}
            aria-label="Найти"
            placeholder="Найти"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              find('next', true, e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                find(e.shiftKey ? 'prev' : 'next');
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
              }
            }}
            className={`h-(--h-control-row) w-60 min-w-0 shrink rounded-sm border bg-background px-2 text-body transition-[border-color] dark:bg-input/30 ${problem ? 'border-destructive [--focus-ring-color:var(--destructive)]' : 'border-input focus:border-ring'}`}
          />
          {toggle('caseSensitive', 'Учитывать регистр', <CaseSensitive size={16} />)}
          {toggle('wholeWord', 'Слово целиком', <WholeWord size={16} />)}
          {toggle('regex', 'Регулярное выражение', <Regex size={16} />)}
          <span
            className="w-16 text-center text-caption text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            {result === null
              ? ''
              : result.count === 0
                ? 'нет'
                : `${result.index + 1} из ${result.count}`}
          </span>
          <IconButton
            label="Предыдущее"
            shortcut="Shift+Enter"
            className="rounded-sm"
            icon={<ArrowUp size={16} />}
            onClick={() => find('prev')}
          />
          <IconButton
            label="Следующее"
            shortcut="Enter"
            className="rounded-sm"
            icon={<ArrowDown size={16} />}
            onClick={() => find('next')}
          />
          <IconButton
            label="Закрыть поиск"
            shortcut="Esc"
            className="rounded-sm"
            icon={<X size={16} />}
            onClick={close}
          />
        </div>
      </ControlSizeProvider>
      {problem && (
        <p role="alert" className="px-2 pb-1 text-caption text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}
