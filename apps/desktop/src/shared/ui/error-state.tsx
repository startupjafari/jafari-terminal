import type { ReactNode } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';

export interface ErrorStateProps {
  /** Short human message («Docker не отвечает»); default «Не удалось загрузить данные». */
  title?: string;
  /** What happened / what to do, one sentence (the IPC error's message). */
  message?: ReactNode;
  /** Technical text (stderr, error code, command) — collapsed under «Технические подробности», selectable. */
  details?: string;
  /** Shows «Повторить». */
  onRetry?: () => void;
  /** A retry in progress (the button spins). */
  retrying?: boolean;
  retryLabel?: string;
  /** Extra buttons next to «Повторить» (open settings, use sudo…). */
  actions?: ReactNode;
  /**
   * `block` (default) — centred in the free height of a panel / table body;
   * `inline` — a left-aligned row inside a card or above a list.
   */
  variant?: 'block' | 'inline';
  className?: string;
}

/**
 * A failed load: an icon, a short message, optional technical details (native
 * <details>: keyboard and screen readers for free) and «Повторить». `role="alert"`.
 * Never shown as an empty list or zeros.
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
        'flex gap-2',
        block
          ? 'min-h-0 flex-1 flex-col items-center justify-center px-4 py-6 text-center'
          : 'items-start rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2',
        className,
      )}
    >
      <AlertTriangle
        aria-hidden
        className={cn(
          'shrink-0 text-destructive',
          block ? 'size-(--icon-lg)' : 'mt-0.5 size-(--icon)',
        )}
      />
      <div
        className={cn('flex min-w-0 flex-col gap-0.5', block ? 'max-w-lg items-center' : 'flex-1')}
      >
        <p className="text-heading">{title}</p>
        {message && <p className="text-body break-words text-muted-foreground">{message}</p>}
        {details && (
          <details className="mt-1 w-full text-left">
            <summary className="w-fit rounded-sm text-caption text-muted-foreground hover:text-foreground">
              {t('ui.error.details')}
            </summary>
            <pre
              data-selectable=""
              className="mt-1 max-h-40 overflow-auto rounded-md border border-border bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap"
            >
              {details}
            </pre>
          </details>
        )}
      </div>
      {(onRetry || actions) && (
        <div className={cn('flex shrink-0 flex-wrap gap-2', block && 'mt-1 justify-center')}>
          {onRetry && (
            <Button size="sm" variant="outline" loading={retrying} onClick={onRetry}>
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
