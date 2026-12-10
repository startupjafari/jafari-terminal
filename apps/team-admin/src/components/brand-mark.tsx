import logoUrl from '../assets/logo.svg';
import { cn } from '../lib/utils';

/**
 * The product logo (assets/brand/logo.svg: «>_» and a blue cursor on a dark tile),
 * the same picture as the desktop app's icon. Decorative: the product name is
 * always written next to it.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <img
      src={logoUrl}
      alt=""
      aria-hidden
      draggable={false}
      className={cn('size-9 shrink-0 select-none', className)}
    />
  );
}
