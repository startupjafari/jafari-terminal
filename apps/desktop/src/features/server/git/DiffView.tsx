import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { GitDiff, GitDiffFile } from '@jafari-terminal/shared-types';

import { EmptyState } from '../../../shared/ui/empty-state';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';

/** Lines drawn per file before «show all» (a 4 MB diff is ~100k lines). */
const LINES_PER_FILE = 2000;
/** Above this many lines in all, files start collapsed. */
const COLLAPSE_OVER = 4000;

function fileName(f: GitDiffFile): string {
  if (f.oldPath && f.newPath && f.oldPath !== f.newPath) return `${f.oldPath} → ${f.newPath}`;
  return f.newPath ?? f.oldPath ?? '';
}

/**
 * A unified diff (ТЗ §20 «Визуальный Diff»): per file a header with the
 * counts, then hunks with old/new line numbers; additions green, deletions
 * red. Long files are cut with a button to draw the rest.
 */
export function DiffView({ diff, className }: { diff: GitDiff; className?: string }) {
  const total = diff.files.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.lines.length, 0), 0);
  if (diff.files.length === 0) {
    return <EmptyState title={t('git.diffEmpty')} />;
  }
  return (
    <div className={cn('flex flex-col gap-2 p-2', className)} aria-label={t('git.diff')}>
      {diff.truncated && (
        <p role="status" className="rounded-lg bg-warning/10 p-2 text-body">
          {t('git.diffTruncated')}
        </p>
      )}
      {diff.files.map((f, i) => (
        <DiffFile key={`${fileName(f)}-${i}`} file={f} collapsed={total > COLLAPSE_OVER} />
      ))}
    </div>
  );
}

function DiffFile({ file, collapsed }: { file: GitDiffFile; collapsed: boolean }) {
  const [open, setOpen] = useState(!collapsed);
  const [all, setAll] = useState(false);
  const lines = file.hunks.reduce((n, h) => n + h.lines.length + 1, 0);
  // Hunks cut to the line budget (a header counts as a line), computed
  // before rendering.
  const hunks: { header: string; lines: GitDiffFile['hunks'][number]['lines'] }[] = [];
  let budget = all ? Number.POSITIVE_INFINITY : LINES_PER_FILE;
  for (const h of file.hunks) {
    if (budget <= 0) break;
    hunks.push({ header: h.header, lines: h.lines.slice(0, Math.max(0, budget)) });
    budget -= h.lines.length + 1;
  }
  return (
    <section className="overflow-hidden rounded-lg border border-border">
      <button
        type="button"
        className="flex w-full items-center gap-2 bg-muted/60 px-2 py-1 text-left text-body"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? (
          <ChevronDown className="size-(--icon)" aria-hidden />
        ) : (
          <ChevronRight className="size-(--icon)" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate font-mono">{fileName(file)}</span>
        <span className="text-success tabular-nums">+{file.additions}</span>
        <span className="text-destructive tabular-nums">−{file.deletions}</span>
      </button>
      {open && file.binary && (
        <p className="px-2 py-1 text-body text-muted-foreground">{t('git.binary')}</p>
      )}
      {open && !file.binary && (
        <div className="overflow-x-auto font-mono text-mono leading-5">
          {hunks.map((h, hi) => {
            const shown = h.lines;
            return (
              <div key={hi}>
                <div className="bg-primary/5 px-2 text-muted-foreground">{h.header}</div>
                {shown.map((l, li) => (
                  <div
                    key={li}
                    className={cn(
                      'flex whitespace-pre',
                      l.kind === 'add' && 'bg-success/10',
                      l.kind === 'delete' && 'bg-destructive/10',
                      l.kind === 'noNewline' && 'text-muted-foreground italic',
                    )}
                  >
                    <span className="w-12 shrink-0 pr-1 text-right text-muted-foreground select-none">
                      {l.oldNo ?? ''}
                    </span>
                    <span className="w-12 shrink-0 pr-1 text-right text-muted-foreground select-none">
                      {l.newNo ?? ''}
                    </span>
                    <span className="w-4 shrink-0 text-center select-none" aria-hidden>
                      {l.kind === 'add' ? '+' : l.kind === 'delete' ? '−' : ' '}
                    </span>
                    <span className="pr-2">{l.text}</span>
                  </div>
                ))}
              </div>
            );
          })}
          {!all && lines > LINES_PER_FILE && (
            <button
              type="button"
              className="w-full bg-muted/40 px-2 py-1 text-left text-body text-primary"
              onClick={() => setAll(true)}
            >
              {t('git.showAllLines', { n: lines })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
