import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { CircleAlert, CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';

import { cn } from '../lib/utils';

// StudentHub alert: an inline notice above a list or inside a form. A lucide icon takes
// the left column: the variant's own icon by default, or the one passed as the first
// child; the status variants repeat the Badge pair (tinted fill + the token's own text
// colour).
const alertVariants = cva(
  'relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-xl border px-4 py-3 text-sm has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current',
  {
    variants: {
      variant: {
        default: 'bg-card text-card-foreground',
        destructive:
          'border-destructive/30 bg-destructive/10 text-destructive *:data-[slot=alert-description]:text-destructive/90',
        warning:
          'border-warning/30 bg-warning/10 text-warning *:data-[slot=alert-description]:text-warning/90',
        success:
          'border-success/30 bg-success/10 text-success *:data-[slot=alert-description]:text-success/90',
        info: 'border-info/30 bg-info/10 text-info *:data-[slot=alert-description]:text-info/90',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

type AlertVariant = NonNullable<VariantProps<typeof alertVariants>['variant']>;

/** The icon each variant shows when the caller passes none (as in StudentHub). */
const VARIANT_ICON: Record<AlertVariant, LucideIcon> = {
  default: Info,
  destructive: CircleAlert,
  warning: TriangleAlert,
  success: CircleCheck,
  info: Info,
};

/** Whether the first child is the caller's own icon (anything but the title or text). */
function startsWithIcon(children: React.ReactNode): boolean {
  const first = React.Children.toArray(children)[0];
  return (
    React.isValidElement(first) && first.type !== AlertTitle && first.type !== AlertDescription
  );
}

function Alert({
  className,
  variant,
  role = 'alert',
  children,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  const Icon = VARIANT_ICON[variant ?? 'default'];
  return (
    <div
      data-slot="alert"
      // `role="status"` for a notice that is not an error (a hint, «N changes wait»).
      role={role}
      className={cn(alertVariants({ variant }), className)}
      {...props}
    >
      {!startsWithIcon(children) && <Icon aria-hidden />}
      {children}
    </div>
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn('col-start-2 min-h-4 font-medium tracking-tight', className)}
      {...props}
    />
  );
}

function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'col-start-2 grid justify-items-start gap-1 text-sm text-muted-foreground [&_p]:leading-relaxed',
        className,
      )}
      {...props}
    />
  );
}

export { Alert, AlertTitle, AlertDescription, alertVariants };
