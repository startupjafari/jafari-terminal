import type { ButtonHTMLAttributes, ReactNode } from 'react';

import { Button as KitButton } from '../shared/ui/button';
import { useScopedControlSize } from '../shared/ui/control-size-context';

/**
 * Jafari Terminal API over StudentHub's Button (`shared/ui/button`): the same look,
 * focus ring and loading state everywhere. Variants map onto the kit's:
 * primary → default, secondary → outline, ghost → ghost, danger → destructive.
 * Sizes follow the height scale (`--control-*` → `--h-*`, styles/desktop.css):
 * `md` (32 px) is the default control and `lg` (32 px) matches form fields,
 * `sm` (24 px) is for toolbars, table rows and icon buttons. Icons are 16 px.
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
  return (
    <span
      aria-hidden
      className="inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}
