import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';

import { Button } from '../../components/Button';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { SearchInput } from '../../shared/ui/search-input';

import { fuzzyFilter } from './fuzzy';

export interface PickItem {
  id: string;
  label: string;
  /** Second line / right side, also searched. */
  detail?: string;
  group?: string;
  /** Extra search words, not shown. */
  keywords?: string;
  hint?: string | null;
  icon?: ReactNode;
  run: (alt: boolean) => void;
}

/**
 * Keyboard-first list in a modal: type to filter, ↑/↓ to move, Enter to run
 * (Ctrl+Enter = the alternative action), Esc to close. Built on the same Radix
 * dialog as StudentHub's windows: dimmed backdrop, focus trap, enter animation.
 */
export function QuickPick({
  open,
  label,
  placeholder,
  items,
  onClose,
  footer,
  empty = 'Ничего не найдено',
}: {
  open: boolean;
  label: string;
  placeholder: string;
  items: PickItem[];
  onClose: () => void;
  footer?: ReactNode;
  empty?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();

  const shown = useMemo(
    () =>
      fuzzyFilter(
        items,
        query,
        (i) => `${i.label} ${i.detail ?? ''} ${i.group ?? ''} ${i.keywords ?? ''}`,
      ).slice(0, 200),
    [items, query],
  );
  const current = Math.min(active, Math.max(0, shown.length - 1));

  useEffect(() => {
    list.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const close = () => {
    setQuery('');
    setActive(0);
    onClose();
  };
  const run = (item: PickItem | undefined, alt: boolean) => {
    if (!item) return;
    close();
    // After the dialog has closed and the browser has put focus back where it
    // was — otherwise that restore steals focus from what the item opens.
    setTimeout(() => item.run(alt), 0);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(o) => !o && close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay/40 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-label={label}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus();
          }}
          className="fixed top-[12vh] left-1/2 z-50 flex max-h-[64vh] w-150 max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-(--radius-surface) border border-border bg-popover text-popover-foreground shadow-float data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <DialogPrimitive.Title className="sr-only">{label}</DialogPrimitive.Title>
          <div className="flex shrink-0 items-center border-b border-border p-2">
            <SearchInput
              inputRef={input}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={shown[current] ? `${listId}-${current}` : undefined}
              aria-label={label}
              placeholder={placeholder}
              value={query}
              onValueChange={(v) => {
                setQuery(v);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActive((current + 1) % Math.max(1, shown.length));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActive((current - 1 + shown.length) % Math.max(1, shown.length));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  run(shown[current], e.ctrlKey || e.metaKey);
                } else if (e.key === 'Escape') {
                  // Esc closes the palette at once (not «clear first»): prevented here,
                  // SearchInput leaves it alone.
                  e.preventDefault();
                  e.stopPropagation();
                  close();
                }
              }}
              className="min-w-0 flex-1"
            />
          </div>
          <ul
            ref={list}
            id={listId}
            role="listbox"
            aria-label={label}
            className="min-h-0 flex-1 overflow-auto p-1"
          >
            {shown.length === 0 && (
              <li role="presentation" className="px-3 py-4">
                {/* Typed text that matches nothing ≠ an empty list: the first offers to
                    clear the search, the second says why the list is empty. */}
                {query && items.length > 0 ? (
                  <EmptyState
                    fill={false}
                    title={t('ui4.ds.filtered.title')}
                    description={t('ui4.ds.filtered.hint', { query })}
                    action={
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setQuery('');
                          setActive(0);
                          input.current?.focus();
                        }}
                      >
                        {t('ui4.ds.filtered.resetSearch')}
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState fill={false} title={empty} />
                )}
              </li>
            )}
            {shown.map((item, i) => {
              const header = item.group && item.group !== shown[i - 1]?.group;
              return (
                <li key={item.id} role="presentation">
                  {header && (
                    <p
                      role="presentation"
                      className="px-2 pt-2 pb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase"
                    >
                      {item.group}
                    </p>
                  )}
                  <div
                    id={`${listId}-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={i === current}
                    onMouseMove={() => setActive(i)}
                    onClick={(e) => run(item, e.ctrlKey || e.metaKey)}
                    className={cn(
                      'flex min-h-(--h-md) items-center gap-2 rounded-lg px-2 py-1 text-body transition-colors',
                      i === current ? 'bg-selection text-foreground' : 'text-foreground',
                    )}
                  >
                    {item.icon && (
                      <span
                        className={cn(
                          'flex shrink-0 [&_svg]:size-(--icon)',
                          i === current ? 'text-primary' : 'text-muted-foreground',
                        )}
                      >
                        {item.icon}
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{item.label}</span>
                      {item.detail && (
                        <span className="block truncate font-mono text-mono text-muted-foreground">
                          {item.detail}
                        </span>
                      )}
                    </span>
                    {item.hint && (
                      <kbd className="shrink-0 rounded-sm bg-muted px-2 font-sans text-caption text-muted-foreground ring-1 ring-border">
                        {item.hint}
                      </kbd>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {footer && (
            <div className="flex min-h-(--h-sm) items-center border-t border-border bg-muted/40 px-3 text-caption text-muted-foreground">
              {footer}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
