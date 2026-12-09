import type { ComponentProps, KeyboardEvent, RefObject } from 'react';
import { useRef } from 'react';
import { Search, X } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import type { ControlSize } from './control-size';
import { Input } from './input';

export interface SearchInputProps extends Omit<
  ComponentProps<'input'>,
  'value' | 'onChange' | 'size' | 'type' | 'ref'
> {
  value: string;
  onValueChange: (value: string) => void;
  /** Shortcut hint drawn at the right edge while the field is empty, e.g. «Ctrl+F». Display only. */
  shortcut?: string;
  /**
   * Leave out: the area's control height (`--h-control` in a bar, the row's inside a
   * `ControlSizeProvider size="sm"`). An explicit size only for a deliberate exception.
   */
  size?: ControlSize;
  /** Esc on an empty field (the clear already happened): close the search, return focus… */
  onEscape?: () => void;
  /** The input element (focus it from a shortcut). */
  inputRef?: RefObject<HTMLInputElement | null>;
  /** Classes of the outer box (width: `w-56`, `flex-1`…). */
  className?: string;
}

/**
 * The search field: magnifier icon, a clear button (×) while there is text, Esc clears
 * (a second Esc on the empty field calls `onEscape` and is not swallowed). Controlled:
 * the consumer keeps the text and filters its own rows (or passes it to
 * `DataTable filterText`).
 */
export function SearchInput({
  value,
  onValueChange,
  shortcut,
  size,
  onEscape,
  inputRef,
  className,
  placeholder = t('ui.search.placeholder'),
  onKeyDown,
  disabled,
  ...rest
}: SearchInputProps) {
  const local = useRef<HTMLInputElement | null>(null);
  const own = inputRef ?? local;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || e.key !== 'Escape') return;
    if (value) {
      e.preventDefault();
      e.stopPropagation();
      onValueChange('');
    } else {
      onEscape?.();
    }
  };

  return (
    <div data-slot="search-input" className={cn('relative flex min-w-0 items-center', className)}>
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2 size-(--icon) text-muted-foreground"
      />
      <Input
        ref={own}
        type="search"
        size={size}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={rest['aria-label'] ?? placeholder}
        onChange={(e) => onValueChange(e.target.value)}
        onKeyDown={handleKeyDown}
        // Native WebKit clear button off: ours is the same everywhere. The shortcut hint
        // gets room of its own, so the placeholder never runs under it.
        className={cn(
          'pl-8 [&::-webkit-search-cancel-button]:appearance-none',
          shortcut && !value ? 'pr-16' : 'pr-8',
        )}
        {...rest}
      />
      {value ? (
        <button
          type="button"
          aria-label={t('ui.search.clear')}
          title={t('ui.search.clear')}
          disabled={disabled}
          onClick={() => {
            onValueChange('');
            own.current?.focus();
          }}
          // 4 px inside the field at any height (a 24 px row field too, not past its edges).
          className="absolute inset-y-1 right-1 flex aspect-square items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X aria-hidden className="size-(--icon)" />
        </button>
      ) : (
        shortcut && (
          <kbd
            aria-hidden
            className="pointer-events-none absolute right-2 rounded-sm border border-border px-1 font-sans text-caption text-subtle-foreground"
          >
            {shortcut}
          </kbd>
        )
      )}
    </div>
  );
}
