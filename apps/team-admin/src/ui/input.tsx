import * as React from 'react';

import { cn } from '../lib/utils';
import { FIELD_SIZE, type ControlSize } from './control-size';
import { useControlSize } from './control-size-context';

/** Classes shared by Input, Textarea and SelectTrigger: one field look. */
export const FIELD_BASE =
  'w-full min-w-0 rounded-xl border border-input bg-background transition-[color,box-shadow,border-color] outline-none placeholder:text-muted-foreground/70 hover:border-ring/50 focus-visible:border-ring focus-visible:ring-4 focus-visible:ring-ring/15 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-4 aria-invalid:ring-destructive/15 read-only:bg-muted/50 dark:bg-input/30 dark:disabled:bg-input/60';

function Input({
  className,
  type,
  size: sizeProp,
  ...props
}: Omit<React.ComponentProps<'input'>, 'size'> & { size?: ControlSize }) {
  const size = useControlSize(sizeProp, 'lg');
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        // StudentHub input: `rounded-xl`, a smooth hover and a «breathing» blue focus.
        // Height from the control scale, so a field and a button of one size line up.
        FIELD_BASE,
        'py-2 file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground',
        FIELD_SIZE[size],
        className,
      )}
      {...props}
    />
  );
}

export { Input };
