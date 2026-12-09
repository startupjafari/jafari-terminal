import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

import { Input } from '../shared/ui/input';
import { Label } from '../shared/ui/label';
import { cn } from '../shared/lib/utils';

/**
 * Labelled form field in StudentHub's style: label, control, then error or hint.
 * Type roles from styles/tokens.css: the label is `text-label` (14/20, 500, a full line
 * height — the kit's `leading-none` let a wrapped label overlap itself), the hint and the
 * error `text-caption`. 4 px between the rows: with the label's full line height that is
 * the same visual gap the old 8 px gave a 14 px line.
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
  error?: string | null;
  children: (id: string) => ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children(id)}
      {error ? (
        <p role="alert" className="text-caption text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p className="text-caption text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/**
 * StudentHub's Input at the area's control height: `--h-control` (32 px) in forms and
 * bars, the row's inside `ControlSizeProvider size="sm"`.
 */
export function TextInput({
  className,
  size: _size,
  ...rest
}: InputHTMLAttributes<HTMLInputElement>) {
  return <Input className={className} {...rest} />;
}
