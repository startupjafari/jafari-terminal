import { Loader2 } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Skeleton } from './skeleton';

export interface LoadingStateProps {
  /** Text next to the spinner; default «Загрузка…». Also the screen-reader text. */
  label?: string;
  /**
   * `inline` (default) — a 16 px spinner and the label in one line (a toolbar, a cell,
   * the line above a list);
   * `block` — the same, centred in the free height of a panel;
   * `rows` — skeleton rows `--table-row-height` tall (a list / table about to appear).
   */
  variant?: 'inline' | 'block' | 'rows';
  /** Skeleton rows for `rows` (default 6). */
  rows?: number;
  className?: string;
}

/** Loading indicator: spinner or skeleton rows, `role="status"` + `aria-busy`. */
export function LoadingState({
  label = t('ui.loading'),
  variant = 'inline',
  rows = 6,
  className,
}: LoadingStateProps) {
  if (variant === 'rows') {
    return (
      <div
        role="status"
        aria-busy="true"
        data-slot="loading-state"
        className={cn('flex flex-col gap-1 p-2', className)}
      >
        <span className="sr-only">{label}</span>
        {Array.from({ length: rows }, (_, i) => (
          <Skeleton
            key={i}
            className="h-(--table-row-height) w-full"
            style={{ opacity: 1 - i / (rows + 2) }}
          />
        ))}
      </div>
    );
  }
  return (
    <div
      role="status"
      aria-busy="true"
      data-slot="loading-state"
      className={cn(
        'flex items-center gap-2 text-body text-muted-foreground',
        variant === 'block' && 'min-h-0 flex-1 justify-center px-4 py-6',
        className,
      )}
    >
      <Loader2 aria-hidden className="size-(--icon) shrink-0 animate-spin" />
      <span className="truncate">{label}</span>
    </div>
  );
}
