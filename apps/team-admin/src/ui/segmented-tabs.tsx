import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '../lib/utils';

export interface SegmentedTabItem<T extends string> {
  value: T;
  label: ReactNode;
  /** A counter after the label (pending requests, for example). 0 is not shown. */
  count?: number;
  /** `accent` — a solid accent pill: «something waits for you here». */
  countTone?: 'accent' | 'muted';
  icon?: LucideIcon;
}

export interface SegmentedTabsProps<T extends string> {
  items: readonly SegmentedTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the group. */
  'aria-label'?: string;
  /** Tabs share the row's width equally (a switch inside a dialog or a card). */
  stretch?: boolean;
  className?: string;
}

/**
 * StudentHub's section / filter switch: a `bg-muted/50` track, the active item raised
 * on `bg-background`. 40 px tall — the height of every toolbar control, so it lines up
 * with the search field and buttons next to it. Buttons with `aria-pressed`, not
 * `role="tab"`: there is no tabpanel tied to them (with panels use `Tabs`).
 */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  'aria-label': ariaLabel,
  stretch = false,
  className,
}: SegmentedTabsProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-slot="segmented-tabs"
      className={cn(
        'flex h-10 max-w-full min-w-0 shrink-0 items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted/50 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        stretch && 'w-full',
        className,
      )}
    >
      {items.map((item) => {
        const isActive = item.value === value;
        const Icon = item.icon;
        return (
          <button
            key={item.value}
            type="button"
            aria-pressed={isActive}
            onClick={() => onChange(item.value)}
            className={cn(
              'flex h-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
              stretch && 'flex-1 justify-center',
              isActive
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {Icon && <Icon className="size-4 shrink-0" aria-hidden />}
            {item.label}
            {!!item.count && (
              <span
                className={cn(
                  'inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[0.6875rem] font-semibold tabular-nums',
                  item.countTone === 'accent'
                    ? 'bg-primary text-primary-foreground'
                    : item.countTone === 'muted'
                      ? 'bg-muted-foreground/60 text-white'
                      : isActive
                        ? 'bg-primary/15 text-primary'
                        : 'bg-foreground/10 text-muted-foreground',
                )}
              >
                {item.count > 99 ? '99+' : item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
