import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import { Loader2 } from 'lucide-react';

import { cn } from '../lib/utils';
import { CONTROL_SIZE, CONTROL_SQUARE, type ControlSize } from './control-size';
import { useControlSize } from './control-size-context';

// StudentHub button: `rounded-xl`, a soft «breathing» focus halo (ring-4 ring/20), a
// one-pixel press. `transform` is deliberately outside the transition list: the press
// response must be instant; colour and shadow keep their transition.
const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-xl text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,opacity] duration-150 outline-none select-none focus-visible:ring-4 focus-visible:ring-ring/20 active:translate-y-px disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90',
        outline:
          'border border-input bg-background hover:border-ring/50 hover:bg-muted hover:text-foreground aria-expanded:bg-muted dark:bg-input/30 dark:hover:bg-input/50',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        ghost: 'hover:bg-muted hover:text-foreground aria-expanded:bg-muted',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:ring-destructive/20',
        link: 'text-primary underline-offset-4 transition-colors hover:text-primary/70 hover:underline',
      },
      // Height from the shared control scale (control-size.ts): the same four heights
      // as fields and selects. An icon button is the same size as a square: prop `icon`.
      size: CONTROL_SIZE,
    },
    defaultVariants: {
      variant: 'default',
      size: 'lg',
    },
  },
);

function Button({
  className,
  variant = 'default',
  size: sizeProp,
  icon = false,
  asChild = false,
  loading = false,
  disabled,
  children,
  ...props
}: React.ComponentProps<'button'> &
  Omit<VariantProps<typeof buttonVariants>, 'size'> & {
    size?: ControlSize;
    /** Icon button: a square of the chosen size, no horizontal padding. */
    icon?: boolean;
    asChild?: boolean;
    /** A request in progress: muted grey, a spinner in the middle, the width kept. */
    loading?: boolean;
  }) {
  // `lg` (40 px) by default; inside a table row (ControlSizeProvider sm) the row's size.
  const size = useControlSize(sizeProp, 'lg');
  const Comp = asChild ? Slot.Root : 'button';
  // `loading` does not combine with `asChild` (Slot expects one child): ignored there.
  const isLoading = loading && !asChild;

  return (
    <Comp
      data-slot="button"
      className={cn(
        buttonVariants({ variant, size }),
        icon && CONTROL_SQUARE[size],
        isLoading &&
          'pointer-events-none bg-muted text-muted-foreground hover:bg-muted disabled:opacity-70',
        className,
      )}
      disabled={asChild ? undefined : disabled || isLoading}
      aria-busy={isLoading || undefined}
      {...props}
    >
      {isLoading ? (
        // The original content keeps the width: otherwise the button collapses to a
        // circle and a row of buttons jumps for the time of the request.
        <span className="grid place-items-center">
          <span className="invisible col-start-1 row-start-1 inline-flex items-center gap-2">
            {children}
          </span>
          <Loader2 className="col-start-1 row-start-1 size-4 animate-spin" aria-hidden />
        </span>
      ) : (
        children
      )}
    </Comp>
  );
}

export { Button, buttonVariants };
