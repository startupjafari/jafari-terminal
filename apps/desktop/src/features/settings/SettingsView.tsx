import { useEffect, useId } from 'react';

import { openAuxWindow } from '../../app/auxWindows';
import { cn } from '../../shared/lib/utils';
import { t } from '../../shared/i18n';
import { Panel } from '../../shared/ui/panel';
import { Skeleton } from '../../shared/ui/skeleton';
import { describeError } from '../../ipc/errors';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';

/**
 * The main window's former Settings section. Settings now live in their own
 * window (`windows/SettingsWindow.tsx`, panes in `panes.tsx`); whatever still
 * shows this section opens that window and goes back to the terminals.
 */
export function SettingsView() {
  useEffect(() => {
    useUi.getState().setView('terminals');
    openAuxWindow('settings').catch((e) => toast.error(describeError(e)));
  }, []);
  return null;
}

/** A choice of a few values shown side by side (radio group), applied at once. */
export function Segments<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    // As high as the fields and selects beside it (`--h-control`) in either density.
    <div
      role="radiogroup"
      aria-label={label}
      className="flex h-(--h-control) shrink-0 gap-1 rounded-xl bg-muted p-1"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'h-full rounded-sm px-3 text-label whitespace-nowrap transition-colors',
            value === o.value
              ? 'bg-card text-foreground ring-1 ring-border'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A settings group: a panel (`Panel`, ADR-0035 §8) — its title (+ one-line
 * purpose, which wraps instead of being cut) in the panel's header, the rows
 * below, divided by hairlines — the same on every OS, in the app's own style
 * (the window is part of Jafari Terminal, not a system panel). The header is
 * drawn here rather than by `Panel`'s `title`: a group's purpose may need two
 * lines, and the panel's own description is one truncated line.
 */
export function Section({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    // shrink-0: groups stack in a scrolling column and never squeeze each other.
    <Panel aria-labelledby={id} className="shrink-0">
      <header
        data-slot="panel-header"
        className="flex min-h-(--h-toolbar) flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2"
      >
        <div className="min-w-48 flex-1">
          <h2 id={id} className="text-heading text-foreground">
            {title}
          </h2>
          {subtitle && <p className="text-caption break-words text-muted-foreground">{subtitle}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </header>
      <div data-group-body className="flex min-w-0 flex-col divide-y divide-border">
        {children}
      </div>
    </Panel>
  );
}

/**
 * A setting: its name (`label` role) and description (`caption`, muted) on
 * the left, the control (`--h-md` high) on the right, both on the row's
 * vertical centre; at least 56 px high. `id` makes it a target of the settings search (`search.ts`). The
 * text keeps 240 px: where the control does not fit beside it, the control
 * goes under the text, to the right, instead of squeezing or cutting it.
 */
export function Row({
  id,
  label,
  hint,
  children,
}: {
  /** Search target id (`SETTINGS_INDEX`). */
  id?: string;
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting={id}
      className="flex min-h-14 flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3 transition-colors data-[found]:bg-primary/10"
    >
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-label break-words text-foreground">{label}</p>
        {hint && (
          <div className="mt-0.5 text-caption break-words text-muted-foreground">{hint}</div>
        )}
      </div>
      <div className="ml-auto flex max-w-full min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
        {children}
      </div>
    </div>
  );
}

/**
 * Rows of a group while what they show is loading: the shape of `Row` (name and
 * description on the left, a control on the right, the same height), so nothing moves
 * when the values arrive.
 */
export function RowsSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div role="status" aria-busy="true" className="flex min-w-0 flex-col divide-y divide-border">
      <span className="sr-only">{t('ui.loading')}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex min-h-14 items-center justify-between gap-x-6 px-4 py-3">
          <div className="flex min-w-0 flex-1 basis-60 flex-col gap-2">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-3 w-2/3 opacity-70" />
          </div>
          <Skeleton className="h-(--h-control) w-32 shrink-0" />
        </div>
      ))}
    </div>
  );
}

/**
 * The name and description over a block that is not a one-line row (the
 * theme cards, an import form, a preview): the same type as a row's.
 */
export function BlockTitle({ label, hint }: { label: string; hint?: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-label break-words text-foreground">{label}</p>
      {hint && <div className="mt-0.5 text-caption break-words text-muted-foreground">{hint}</div>}
    </div>
  );
}

/**
 * A block of a settings group that is not one setting (an intro, an import
 * form, a list): the rows' side padding, so its text lines up with theirs.
 */
export function GroupBlock({
  id,
  className,
  children,
}: {
  /** Search target id, as a row's. */
  id?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting={id}
      className={cn('px-4 py-3 transition-colors data-[found]:bg-primary/10', className)}
    >
      {children}
    </div>
  );
}
