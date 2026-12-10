import { useRef, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '../lib/utils';

/** The product mark of the shell's sidebar: «>_» in a rounded square. */
function Mark({ inverse = false }: { inverse?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-9 shrink-0 items-center justify-center rounded-xl font-mono text-sm font-semibold',
        inverse ? 'bg-primary-foreground text-primary' : 'bg-primary text-primary-foreground',
      )}
    >
      &gt;_
    </span>
  );
}

const DOTS = (alpha: number): CSSProperties => ({
  backgroundImage: `radial-gradient(circle, rgb(255 255 255 / ${alpha}) 1px, transparent 1.5px)`,
  backgroundSize: '24px 24px',
});

/** Bright dots, shown only around the pointer (`--mx` / `--my`). */
const GLOW: CSSProperties = {
  ...DOTS(0.85),
  maskImage: 'radial-gradient(220px circle at var(--mx) var(--my), black, transparent)',
  WebkitMaskImage: 'radial-gradient(220px circle at var(--mx) var(--my), black, transparent)',
};

const OFF = '-9999px';

export interface AuthPoint {
  icon: LucideIcon;
  text: string;
}

/**
 * The brand half of a signed-out screen (StudentHub mesh-brand-panel): the primary
 * colour under a grid of dots that light up around the pointer. The pointer position
 * goes into CSS variables through a ref, so moving the mouse never re-renders React.
 */
function BrandPanel({
  product,
  title,
  subtitle,
  points,
  footer,
}: {
  product: string;
  title: string;
  subtitle: string;
  points: readonly AuthPoint[];
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const move = (e: PointerEvent<HTMLElement>) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    el.style.setProperty('--my', `${e.clientY - rect.top}px`);
  };
  const leave = () => {
    ref.current?.style.setProperty('--mx', OFF);
    ref.current?.style.setProperty('--my', OFF);
  };
  return (
    <aside
      ref={ref}
      onPointerMove={move}
      onPointerLeave={leave}
      style={{ '--mx': OFF, '--my': OFF } as CSSProperties}
      className="relative hidden w-1/2 flex-col justify-between gap-10 overflow-hidden bg-primary p-10 text-primary-foreground lg:flex"
    >
      <div aria-hidden className="pointer-events-none absolute inset-0" style={DOTS(0.16)} />
      <div aria-hidden className="pointer-events-none absolute inset-0" style={GLOW} />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-linear-to-t from-black/30 to-transparent"
      />

      <div className="relative flex h-10 items-center gap-3">
        <Mark inverse />
        <span className="text-lg leading-6 font-bold">{product}</span>
      </div>

      <div className="relative flex max-w-md flex-col gap-6">
        <div className="flex flex-col gap-3">
          <p className="text-3xl leading-tight font-bold text-balance">{title}</p>
          <p className="text-base leading-6 text-pretty text-primary-foreground/80">{subtitle}</p>
        </div>
        <ul className="flex flex-col gap-3">
          {points.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-3 text-sm leading-5 font-medium">
              <span
                aria-hidden
                className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-white/15"
              >
                <Icon className="size-4.5" />
              </span>
              {text}
            </li>
          ))}
        </ul>
      </div>

      <p className="relative flex h-10 items-center text-sm text-primary-foreground/60">{footer}</p>
    </aside>
  );
}

/**
 * A signed-out screen in the StudentHub auth layout: the brand panel on the left
 * half (from 1024 px), the form card centred in the right half.
 *
 * The right half is three rows: a 40 px bar (the product mark when the brand panel
 * is hidden, `controls` in the right corner), the card, and a 40 px footer line.
 * The bar and the footer are equally tall, so the card is centred in the window
 * both ways; a card taller than the window starts at the top and the half scrolls,
 * the brand panel stays in place.
 */
export function AuthLayout({
  product,
  title,
  subtitle,
  points,
  controls,
  footer,
  children,
}: {
  /** The product name next to the mark. */
  product: string;
  /** The headline of the brand panel (the space name). */
  title: string;
  subtitle: string;
  points: readonly AuthPoint[];
  /** The right corner of the bar: theme and language. */
  controls?: ReactNode;
  /** One muted line: the server version. */
  footer?: ReactNode;
  /** The content of the card. */
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-background">
      <BrandPanel
        product={product}
        title={title}
        subtitle={subtitle}
        points={points}
        footer={footer}
      />
      <div className="sh-scroll flex min-w-0 flex-1 flex-col overflow-y-auto p-6">
        <div className="flex h-10 shrink-0 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3 lg:invisible">
            <Mark />
            <span className="truncate text-sm leading-5 font-semibold">{product}</span>
          </div>
          {controls}
        </div>
        <div className="flex flex-[1_0_auto] items-center justify-center py-6">
          <main className="flex w-full max-w-md flex-col gap-6 rounded-2xl border border-border bg-card p-6 sm:p-8">
            {children}
          </main>
        </div>
        {/* On a wide window the version is in the brand panel: the row stays as a spacer. */}
        <p className="flex h-10 shrink-0 items-center justify-center text-xs text-subtle-foreground lg:invisible">
          {footer}
        </p>
      </div>
    </div>
  );
}
