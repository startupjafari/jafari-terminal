import { useId, useRef, useState, type ReactNode } from 'react';
import { FilterX, SlidersHorizontal, X } from 'lucide-react';

import { t } from '../i18n';
import { Button } from '../ui/button';
import { IconButton } from '../ui/icon-button';
import { Label } from '../ui/label';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '../ui/sheet';

/** How many filters are set: values other than '' and 'all' (the «any» of a select). */
export function countActive(values: object): number {
  return Object.values(values).filter((v) => v !== '' && v !== 'all' && v != null && v !== false)
    .length;
}

/**
 * The filters of a screen, the same on every screen: a «Filters» button in the page
 * header (with the number of filters set) opens them in a panel on the right — an island
 * that floats over the page with a margin on every side, not a strip glued to the edge.
 * The fields stand in one column, each with its caption; the list behind applies every
 * change at once and stays visible (no dark backdrop), «Reset» clears them, «Done» closes.
 * The form is a `search` landmark named `label`.
 *
 * Put it in `Page.actions`, before the screen's own buttons. `status` (how many sessions
 * are live) stands beside the button, in sight without opening the panel.
 */
export function FilterPanel({
  label,
  active,
  onReset,
  status,
  note,
  children,
}: {
  /** Accessible name of the search landmark. */
  label: string;
  /** Filters set (`countActive`): the number on the button; «Reset» needs one. */
  active: number;
  onReset: () => void;
  /** A badge beside the button (how many sessions are live). */
  status?: ReactNode;
  /** An explanation under the fields. */
  note?: ReactNode;
  /** `FilterField` / `FilterToggle` cells. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const fieldsRef = useRef<HTMLDivElement>(null);
  return (
    <>
      {status}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button
            variant="outline"
            aria-label={
              active > 0 ? t('filterPanel.buttonActive', { n: active }) : t('filterPanel.title')
            }
            className="aria-expanded:border-primary aria-expanded:text-primary"
          >
            <SlidersHorizontal aria-hidden />
            {t('filterPanel.title')}
            {active > 0 && (
              <span
                aria-hidden
                className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[0.6875rem] font-semibold text-primary-foreground tabular-nums"
              >
                {active}
              </span>
            )}
          </Button>
        </SheetTrigger>
        <SheetContent
          side="right"
          hideClose
          overlayClassName="bg-transparent backdrop-blur-none"
          // Focus the first field, not the close button (its tooltip would pop up at once).
          onOpenAutoFocus={(e) => {
            const first = fieldsRef.current?.querySelector<HTMLElement>(
              'button, input, [role="combobox"]',
            );
            if (!first) return;
            e.preventDefault();
            first.focus();
          }}
          className="inset-y-3 right-3 h-auto w-[calc(100vw-1.5rem)] max-w-sm gap-0 overflow-hidden rounded-2xl border p-0 shadow-float"
        >
          <form
            role="search"
            aria-label={label}
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              setOpen(false);
            }}
          >
            <div className="flex shrink-0 items-start gap-3 border-b border-border px-5 py-4">
              <span
                aria-hidden
                className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
              >
                <SlidersHorizontal className="size-5" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <SheetTitle>{t('filterPanel.title')}</SheetTitle>
                <SheetDescription className="text-xs leading-4">
                  {active > 0 ? t('filterPanel.leadActive', { n: active }) : t('filterPanel.lead')}
                </SheetDescription>
              </div>
              <SheetClose asChild>
                <IconButton className="-mt-1 -mr-2" label={t('ui.close')} icon={<X />} />
              </SheetClose>
            </div>

            <div
              ref={fieldsRef}
              className="sh-scroll relative flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-5"
            >
              {children}
              {note && (
                <p className="rounded-xl bg-muted/60 p-3 text-xs leading-4 text-pretty text-muted-foreground">
                  {note}
                </p>
              )}
            </div>

            <div className="flex shrink-0 gap-2 border-t border-border px-5 py-4">
              <Button
                type="button"
                variant="outline"
                className="flex-1"
                disabled={active === 0}
                onClick={onReset}
              >
                <FilterX aria-hidden />
                {t('audit.filter.reset')}
              </Button>
              <Button type="submit" className="flex-1">
                {t('filterPanel.done')}
              </Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </>
  );
}

/** One field of a `FilterPanel`: a caption and its control (which takes `id`). */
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
      <Label htmlFor={id}>{label}</Label>
      {children(id)}
    </div>
  );
}

/**
 * A one-press preset (a toggle button across the panel, under its caption).
 * Pressed it takes the primary tint.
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
      <span className="text-sm leading-5 font-medium" aria-hidden>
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
