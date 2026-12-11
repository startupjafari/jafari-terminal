import type { ReactNode } from 'react';

import { cn, titleIfTruncated } from '../lib/utils';

export type NoticeTone = 'info' | 'warning' | 'danger' | 'success';

const TONE: Record<NoticeTone, { box: string; icon: string }> = {
  info: { box: 'border-info/30 bg-info/10', icon: 'text-info' },
  warning: { box: 'border-warning/35 bg-warning/10', icon: 'text-warning' },
  danger: { box: 'border-destructive/30 bg-destructive/10', icon: 'text-destructive' },
  success: { box: 'border-success/30 bg-success/10', icon: 'text-success' },
};

/**
 * A page-level message strip: one 36 px line — the icon, the text (cut with «…», the
 * whole text on hover) and an optional action on the right. For what a page says about
 * itself (changes waiting, «showing one record», how a section works), so the message
 * does not take the room of the table under it. Messages inside a dialog, where
 * they are the content, stay `Alert`s.
 */
export function Notice({
  tone = 'info',
  icon,
  children,
  action,
  role = 'status',
  className,
}: {
  tone?: NoticeTone;
  /** A lucide icon element; sized and coloured here. */
  icon?: ReactNode;
  children: ReactNode;
  /** A link or a link-style button on the right. */
  action?: ReactNode;
  role?: 'status' | 'note' | 'alert';
  className?: string;
}) {
  return (
    <div
      role={role}
      data-slot="notice"
      className={cn(
        'flex min-h-9 shrink-0 items-center gap-2.5 rounded-lg border px-3 py-1.5 text-sm leading-5',
        TONE[tone].box,
        className,
      )}
    >
      {icon && (
        <span className={cn('flex shrink-0 [&_svg]:size-4', TONE[tone].icon)} aria-hidden>
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate" onMouseEnter={titleIfTruncated}>
        {children}
      </span>
      {action && (
        <span className="flex shrink-0 items-center text-sm font-medium [&_a]:text-primary [&_a]:underline-offset-4 [&_a:hover]:underline">
          {action}
        </span>
      )}
    </div>
  );
}
