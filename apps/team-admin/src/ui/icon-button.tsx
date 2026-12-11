import type { ComponentProps, ReactNode } from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { cn } from '../lib/utils';
import { Button } from './button';
import type { ControlSize } from './control-size';
import { useScopedControlSize } from './control-size-context';
import { TooltipContent } from './tooltip';

/** App-level variants (the same names as `components/Button`). */
export type IconButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const KIT_VARIANT = {
  primary: 'default',
  secondary: 'outline',
  ghost: 'ghost',
  danger: 'destructive',
} as const;

export interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** Required: the accessible name and the tooltip text (a verb: «Обновить»). */
  label: string;
  /** The icon (lucide, 16 px by default). */
  icon: ReactNode;
  /** Shortcut shown after the label in the tooltip, e.g. «Ctrl+R». Display only. */
  shortcut?: string;
  /** Tooltip side; `bottom` suits toolbars at the top of a pane. */
  side?: 'top' | 'right' | 'bottom' | 'left';
  /**
   * Default: the area's size (`ControlSizeProvider`), else `lg` — the same 40 px as
   * buttons and fields of a toolbar. Table rows provide `sm` (32 px).
   */
  size?: ControlSize;
  variant?: IconButtonVariant;
  /** Pressed state of a toggle button (aria-pressed + the selection tint). */
  pressed?: boolean;
  /** Busy: a spinner instead of the icon, the button is disabled. */
  busy?: boolean;
}

/**
 * A square icon-only button with a real tooltip (Radix, keyboard-focusable: the
 * tooltip also opens on focus) and `aria-label` = `label`. The one IconButton of the
 * app — `components/Button` re-exports it.
 *
 * It carries its own tooltip provider, so it works in tests and portals without the
 * app shell's `TooltipProvider`. Ref and the props of an outer `asChild` trigger
 * (menu, popover) reach the inner <button>.
 */
export function IconButton({
  label,
  icon,
  shortcut,
  side = 'bottom',
  size,
  variant = 'ghost',
  pressed,
  busy,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const scoped = useScopedControlSize();
  const ariaPressed = rest['aria-pressed'];
  const isPressed = pressed ?? (ariaPressed === true || ariaPressed === 'true');
  return (
    <TooltipPrimitive.Provider delayDuration={400} skipDelayDuration={200}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>
          <Button
            type={type}
            variant={KIT_VARIANT[variant]}
            size={size ?? scoped ?? 'lg'}
            icon
            loading={busy}
            aria-label={label}
            aria-pressed={pressed ?? ariaPressed}
            className={cn(
              variant === 'ghost' && 'text-muted-foreground hover:text-foreground',
              // A quiet danger: red glyph, the tint only on hover — a row of icon buttons
              // stays one weight.
              variant === 'danger' && 'bg-transparent hover:bg-destructive/10',
              isPressed && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary',
              className,
            )}
            {...rest}
          >
            {icon}
          </Button>
        </TooltipPrimitive.Trigger>
        <TooltipContent side={side}>
          {label}
          {shortcut && <span className="ml-2 opacity-70">{shortcut}</span>}
        </TooltipContent>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
