import { useId, type ReactNode } from 'react';

import { cn } from '../lib/utils';
import { CopyIconButton } from './copy';

/*
 * Small pieces shared by the infrastructure screens (servers, policies,
 * authorities, revocations) and their dialogs.
 */

/**
 * The content of a `FormDialog` with Radix checkboxes, selects or switches inside.
 * Radix keeps a hidden, absolutely positioned native input next to each of them; the
 * dialog's scrolling body is not a positioned box, so those inputs stay where they
 * were laid out and stretch the dialog window itself (it then scrolls under its own
 * header when one of them is focused or submitted). This wrapper is the positioned
 * box that makes them scroll with the body. Same 16 px gap as the dialog body.
 */
export function DialogStack({ children }: { children: ReactNode }) {
  return <div className="relative flex min-w-0 flex-col gap-4">{children}</div>;
}

/**
 * A titled block of a dialog form: the look of `SectionPanel` (a header strip with
 * the title and one sentence, the content under it) on a real `fieldset`, so the
 * controls inside are announced as one group. Blocks of one dialog stack with the
 * dialog's own 16 px gap; fields inside go into a `FormGrid`.
 */
export function FormSection({
  title,
  description,
  step,
  tone = 'default',
  actions,
  children,
  className,
}: {
  title: string;
  description?: ReactNode;
  /** The number of the block in a form that is filled in order («1»). */
  step?: number;
  /** `danger`: a block whose content is an emergency path (break-glass). */
  tone?: 'default' | 'danger';
  /** Something on the right of the header (a status, a badge). */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <fieldset
      data-slot="form-section"
      aria-labelledby={id}
      className={cn(
        'flex min-w-0 shrink-0 flex-col rounded-xl border',
        tone === 'danger' ? 'border-destructive/40' : 'border-border',
        className,
      )}
    >
      <div
        className={cn(
          'flex min-h-14 items-center gap-3 rounded-t-xl border-b px-4 py-2.5',
          tone === 'danger'
            ? 'border-destructive/40 bg-destructive/5'
            : 'border-border bg-muted/40',
        )}
      >
        {step !== undefined && (
          <span
            aria-hidden
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary tabular-nums"
          >
            {step}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p
            id={id}
            className={cn(
              'text-sm leading-5 font-semibold',
              tone === 'danger' && 'text-destructive',
            )}
          >
            {title}
          </p>
          {description && (
            <p className="text-xs leading-4 text-pretty text-muted-foreground">{description}</p>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className="flex min-w-0 flex-col gap-4 p-4">{children}</div>
    </fieldset>
  );
}

/** A caption above a block that is not a form control (a code block, a list). */
export function BlockLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p id={id} className="text-sm leading-5 font-medium">
      {children}
    </p>
  );
}

/** A caption, its block and an optional hint, 6 px apart (the rhythm of `Field`). */
export function LabelledBlock({
  label,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <BlockLabel>{label}</BlockLabel>
      {children}
      {hint && <p className="text-xs leading-4 text-pretty text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * A long technical value (a fingerprint, `host:port`) on one line: the middle is cut
 * with «…» when it does not fit, the tail always stays, the whole value is in the
 * tooltip and behind the copy button. It never widens its container.
 */
export function MonoValue({
  value,
  copyLabel,
  tail = 8,
  className,
}: {
  value: string;
  /** Set: a copy button after the value. */
  copyLabel?: string;
  /** How many last characters are never cut. */
  tail?: number;
  className?: string;
}) {
  const cut = value.length > tail * 2 ? value.length - tail : value.length;
  return (
    <span className={cn('flex max-w-full min-w-0 items-center gap-1', className)}>
      <span className="flex min-w-0 font-mono text-mono" title={value}>
        <span className="truncate">{value.slice(0, cut)}</span>
        {cut < value.length && <span className="shrink-0">{value.slice(cut)}</span>}
      </span>
      {copyLabel && <CopyIconButton value={value} label={copyLabel} />}
    </span>
  );
}

/** A numbered list of steps: the number in a circle, the text beside it. */
export function StepList({ steps }: { steps: readonly (ReactNode | false | undefined)[] }) {
  const shown = steps.filter(Boolean);
  return (
    <ol className="flex flex-col gap-3">
      {shown.map((step, i) => (
        <li key={i} className="flex items-start gap-3 text-sm leading-5">
          <span
            aria-hidden
            className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground tabular-nums"
          >
            {i + 1}
          </span>
          <span className="min-w-0 flex-1 pt-0.5 text-pretty">{step}</span>
        </li>
      ))}
    </ol>
  );
}

/**
 * A scrolling list of options with checkboxes inside a form (members to pick): a
 * frame of a fixed height, so two such lists side by side are equally tall whatever
 * they hold.
 */
export function PickList({
  label,
  empty,
  children,
}: {
  /** Accessible name of the group. */
  label: string;
  /** Shown when there is nothing to pick. */
  empty?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="sh-scroll flex h-44 flex-col overflow-y-auto rounded-xl border border-border px-3 py-1.5"
    >
      {empty && (
        <p className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {empty}
        </p>
      )}
      {children}
    </div>
  );
}
