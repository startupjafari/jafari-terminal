import * as React from 'react';
import { Checkbox as CheckboxPrimitive } from 'radix-ui';
import { Check } from 'lucide-react';

import { cn } from '../lib/utils';

// StudentHub checkbox (radix-ui): a rounded square, blue fill when checked, the soft
// focus halo of Input/Select. Controlled through checked/onCheckedChange.
//
// The root and the visible square are different elements: the square stays 20×20, the
// root that takes the click is 28×28 (WCAG 2.5.8 asks for 24×24). A negative margin
// cancels the growth, so in the flow the checkbox still takes 20 px. The frame is
// `--control-border` (≥ 3:1 on every surface): on `--input` the empty square was lost.
function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        'group peer -m-1 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center p-1 outline-none disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <span
        data-slot="checkbox-box"
        className="flex size-5 items-center justify-center rounded-md border border-control-border bg-background text-primary-foreground transition-[color,box-shadow,border-color] group-hover:border-ring group-focus-visible:border-ring group-focus-visible:ring-4 group-focus-visible:ring-ring/15 group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary group-aria-invalid:border-destructive group-aria-invalid:ring-4 group-aria-invalid:ring-destructive/15 dark:bg-input/30"
      >
        <CheckboxPrimitive.Indicator
          data-slot="checkbox-indicator"
          className="flex items-center justify-center text-current"
        >
          <Check className="size-3.5" strokeWidth={3} aria-hidden />
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
