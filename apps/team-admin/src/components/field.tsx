import { useId, type ReactNode } from 'react';

import { cn } from '../lib/utils';
import { Label } from '../ui/label';

/**
 * A labelled form control. `children` receives the ids to wire: `id` for the
 * control, `describedBy` for hint and error (announced by screen readers).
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
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children({ id, describedBy: describedBy || undefined, invalid: Boolean(error) })}
      {hint && (
        <p id={hintId} className="text-caption text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-caption text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** A setting row: text on the left, a switch or checkbox on the right. */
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
    <div className="flex items-center justify-between gap-4 py-2">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="text-label">
          {label}
        </label>
        {description && <p className="text-caption text-muted-foreground">{description}</p>}
      </div>
      {control}
    </div>
  );
}
