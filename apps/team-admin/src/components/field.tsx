import { useId, type ReactNode } from 'react';

import { cn } from '../lib/utils';
import { Label } from '../ui/label';

/**
 * A labelled form control: label, control, hint, error, 6 px apart. `children`
 * receives the ids to wire: `id` for the control, `describedBy` for hint and error
 * (announced by screen readers). Fields of one form go into a `FormGrid`; a field
 * that needs the whole row takes `className="col-span-full"`.
 */
export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  children: (ids: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode;
  className?: string;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : '', error ? errorId : ''].filter(Boolean).join(' ');
  return (
    <div data-slot="field" className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children({ id, describedBy: describedBy || undefined, invalid: Boolean(error) })}
      {hint && (
        <p id={hintId} className="text-xs leading-4 text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-xs leading-4 text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * A setting row: text on the left, a switch or checkbox on the right, at least
 * 56 px tall. Rows of one block stack inside a `SectionPanel flush` (or any
 * `divide-y` column): the text column takes the free width, the control column is
 * as wide as the control, so all switches of a block stand on one vertical line.
 */
export function ToggleRow({
  label,
  description,
  control,
  htmlFor,
}: {
  label: string;
  description?: ReactNode;
  control: ReactNode;
  htmlFor: string;
}) {
  return (
    <div data-slot="toggle-row" className="flex min-h-14 items-center justify-between gap-6 py-2.5">
      <div className="min-w-0 flex-1">
        <label htmlFor={htmlFor} className="text-sm leading-5 font-medium">
          {label}
        </label>
        {description && (
          <p className="text-xs leading-4 text-pretty text-muted-foreground">{description}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center">{control}</div>
    </div>
  );
}
