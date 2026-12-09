import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import { Button as KitButton } from '../shared/ui/button';
import { useScopedControlSize } from '../shared/ui/control-size-context';

/**
 * Jafari Terminal API over StudentHub's Button (`shared/ui/button`): the same look,
 * focus ring and loading state everywhere. Variants map onto the kit's:
 * primary → default, secondary → outline, ghost → ghost, danger → destructive.
 * Height (v4, ADR-0037): leave `size` out — the button takes its area's control height,
 * `--h-control` (32 px; 40 comfortable) in bars, panel headers, forms and dialog footers,
 * `--h-control-row` (24 px) inside a `ControlSizeProvider size="sm"` (table/tree/list
 * rows — DataTable and ListRow set it). An explicit `size` only for a deliberate
 * exception. Icons are 16 px.
 */
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

const KIT_VARIANT = {
  primary: 'default',
  secondary: 'outline',
  ghost: 'ghost',
  danger: 'destructive',
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  busy?: boolean;
}

export function Button({
  variant = 'secondary',
  size,
  icon,
  busy = false,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  const scoped = useScopedControlSize();
  return (
    <KitButton
      type={type}
      variant={KIT_VARIANT[variant]}
      size={size ?? scoped ?? 'md'}
      loading={busy}
      className={className}
      {...rest}
    >
      {icon}
      {children}
    </KitButton>
  );
}

/**
 * Square icon button: `label` is required (aria-label + tooltip). One implementation,
 * `shared/ui/icon-button` — re-exported so the existing imports keep working.
 */
export { IconButton, type IconButtonProps } from '../shared/ui/icon-button';

export function Spinner() {
  // The same spinner as the kit button's loading state.
  return <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />;
}
