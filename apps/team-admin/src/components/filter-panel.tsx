import { useId, type ReactNode } from 'react';
import { FilterX, SlidersHorizontal } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import { Label } from '../ui/label';
import { SectionPanel } from '../ui/section-panel';

const COLUMNS = {
  3: '@md:grid-cols-2 @3xl:grid-cols-3',
  4: '@md:grid-cols-2 @3xl:grid-cols-4',
} as const;

/**
 * The filter block of a log (audit, sessions, recordings): a panel whose header
 * carries the name, an optional status and «Reset», and whose body is a grid of
 * EQUAL tracks — 4 (or 3) in a row, 2 on a narrow panel, 1 below that — so every
 * control has the same width and the same 40 px height. Give it a number of cells
 * that divides by the column count (8 for 4, 6 for 3): no row ends with a hole.
 * It is a `search` landmark named `label`.
 */
export function FilterPanel({
  label,
  columns = 4,
  canReset,
  onReset,
  status,
  note,
  children,
}: {
  /** Accessible name of the search landmark. */
  label: string;
  columns?: keyof typeof COLUMNS;
  /** Something is set: «Reset» is enabled. */
  canReset: boolean;
  onReset: () => void;
  /** A badge before «Reset» (how many sessions are live). */
  status?: ReactNode;
  /** A caption under the grid, at full width. */
  note?: ReactNode;
  /** `FilterField` / `FilterToggle` cells. */
  children: ReactNode;
}) {
  return (
    <form
      role="search"
      aria-label={label}
      className="min-w-0 shrink-0"
      onSubmit={(e) => e.preventDefault()}
    >
      <SectionPanel
        title={t('filterPanel.title')}
        icon={<SlidersHorizontal />}
        actions={
          <>
            {status}
            <Button type="button" variant="outline" disabled={!canReset} onClick={onReset}>
              <FilterX aria-hidden />
              {t('audit.filter.reset')}
            </Button>
          </>
        }
        bodyClassName="gap-4"
      >
        <div className="@container min-w-0">
          <div className={cn('grid grid-cols-1 items-end gap-4', COLUMNS[columns])}>{children}</div>
        </div>
        {note && <p className="text-xs leading-4 text-pretty text-muted-foreground">{note}</p>}
      </SectionPanel>
    </form>
  );
}

/** One cell of a `FilterPanel`: a caption and its control (which takes `id`). */
export function FilterField({
  label,
  children,
}: {
  label: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs leading-4 text-muted-foreground">
        {label}
      </Label>
      {children(id)}
    </div>
  );
}

/**
 * A cell with a one-press preset (a toggle button as wide as its track, under the
 * same caption line as the fields beside it). Pressed it takes the primary tint.
 */
export function FilterToggle({
  caption,
  pressed,
  onToggle,
  icon,
  children,
}: {
  caption: string;
  pressed: boolean;
  onToggle: () => void;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs leading-4 font-medium text-muted-foreground" aria-hidden>
        {caption}
      </span>
      <Button
        type="button"
        variant="outline"
        aria-pressed={pressed}
        onClick={onToggle}
        className="w-full min-w-0 px-3 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
      >
        {icon}
        <span className="min-w-0 truncate">{children}</span>
      </Button>
    </div>
  );
}
