import type { ReactNode } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';
import { STATE_BOX, STATE_FILL } from './empty-state';

export interface ErrorStateProps {
  /** Short human message; default «Could not load the data». */
  title?: string;
  /** What happened / what to do, one sentence. */
  message?: ReactNode;
  /** Technical text (error code, response) — collapsed under «Technical details». */
  details?: string;
  /** Shows «Retry». */
  onRetry?: () => void;
  /** A retry in progress (the button spins). */
  retrying?: boolean;
  retryLabel?: string;
  /** Extra buttons next to «Retry». */
  actions?: ReactNode;
  /**
   * `block` (default) — centred in the box the content would take, exactly as
   * `EmptyState` does (same paddings, icon size, heading);
   * `inline` — a left-aligned strip above a list that still shows older data.
   */
  variant?: 'block' | 'inline';
  className?: string;
}

/**
 * A failed load: an icon, a short message, optional technical details (native
 * <details>) and «Retry». `role="alert"`. Never shown as an empty list or zeros.
 */
export function ErrorState({
  title = t('ui.error.title'),
  message,
  details,
  onRetry,
  retrying,
  retryLabel = t('ui.error.retry'),
  actions,
  variant = 'block',
  className,
}: ErrorStateProps) {
  const block = variant === 'block';
  return (
    <div
      role="alert"
      data-slot="error-state"
      className={cn(
        block
          ? [STATE_BOX, STATE_FILL]
          : 'flex min-w-0 shrink-0 flex-wrap items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3',
        className,
      )}
    >
      {block ? (
        <div
          aria-hidden
          className="flex size-12 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive"
        >
          <AlertTriangle className="size-6" />
        </div>
      ) : (
        <AlertTriangle aria-hidden className="size-4 shrink-0 text-destructive" />
      )}
      <div
        className={cn('flex min-w-0 flex-col gap-1', block ? 'max-w-lg items-center' : 'flex-1')}
      >
        <p className={cn('font-semibold break-words', block ? 'text-base leading-6' : 'text-sm')}>
          {title}
        </p>
        {message && (
          <p className="text-sm text-pretty break-words text-muted-foreground">{message}</p>
        )}
        {details && (
          <details className="w-full text-left">
            <summary className="w-fit rounded-md text-xs text-muted-foreground hover:text-foreground">
              {t('ui.error.details')}
            </summary>
            <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-mono break-all whitespace-pre-wrap">
              {details}
            </pre>
          </details>
        )}
      </div>
      {(onRetry || actions) && (
        <div className={cn('flex shrink-0 flex-wrap gap-2', block && 'mt-1 justify-center')}>
          {onRetry && (
            <Button variant="outline" loading={retrying} onClick={onRetry}>
              <RotateCw aria-hidden />
              {retryLabel}
            </Button>
          )}
          {actions}
        </div>
      )}
    </div>
  );
}
