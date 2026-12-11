import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Plus, X } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';

/** A value to pick: the value itself, a hint in words, the heading it stands under. */
export interface ChipOption {
  value: string;
  hint?: string;
  group?: string;
}

/**
 * A list of short values (principals, CIDRs, IdP groups) as chips inside one field,
 * the kit's select look. With `suggestions` it is a combobox: the field opens a list
 * (grouped, with the hint of each value and a check on the chosen ones); typing
 * filters it, arrows and Enter pick, a click toggles. Free text is added with Enter
 * or a comma (and when the field loses focus); `validate` returns an error text for
 * a value that must not be added. Backspace in the empty field or a chip's × removes.
 */
export function ChipsInput({
  id,
  values,
  onChange,
  placeholder,
  suggestions,
  validate,
  ariaLabel,
  describedBy,
  invalid,
  mono = true,
}: {
  id?: string;
  values: readonly string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  suggestions?: readonly (string | ChipOption)[];
  validate?: (value: string) => string | undefined;
  ariaLabel?: string;
  describedBy?: string;
  invalid?: boolean;
  mono?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const errorId = useId();

  const options: ChipOption[] = (suggestions ?? []).map((s) =>
    typeof s === 'string' ? { value: s } : s,
  );
  const query = draft.trim().toLowerCase();
  const shown = query
    ? options.filter(
        (o) => o.value.includes(query) || (o.hint?.toLowerCase().includes(query) ?? false),
      )
    : options;
  const custom = query !== '' && !options.some((o) => o.value === draft.trim());
  const hasList = options.length > 0;
  const listOpen = open && hasList;

  const add = (raw: string): boolean => {
    const value = raw.trim();
    if (!value) return true;
    if (values.includes(value)) {
      setDraft('');
      return true;
    }
    const problem = validate?.(value);
    if (problem) {
      setError(problem);
      return false;
    }
    onChange([...values, value]);
    setDraft('');
    setError(undefined);
    setActive(-1);
    return true;
  };

  const toggle = (value: string) => {
    onChange(values.includes(value) ? values.filter((v) => v !== value) : [...values, value]);
    setDraft('');
    setError(undefined);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!hasList) return;
      e.preventDefault();
      setOpen(true);
      const n = shown.length;
      if (n === 0) return;
      setActive((i) => (e.key === 'ArrowDown' ? (i + 1) % n : i <= 0 ? n - 1 : i - 1));
    } else if (e.key === 'Enter' || e.key === ',') {
      const picked = listOpen && active >= 0 ? shown[active] : undefined;
      if (e.key === 'Enter' && picked) {
        e.preventDefault();
        toggle(picked.value);
      } else if (draft.trim()) {
        e.preventDefault();
        add(draft);
      } else if (e.key === ',') {
        e.preventDefault();
      }
    } else if (e.key === 'Backspace' && draft === '' && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  // Options under their headings, in the order the headings first appear.
  const groups: { heading?: string; items: { option: ChipOption; index: number }[] }[] = [];
  shown.forEach((option, index) => {
    let group = groups.find((g) => g.heading === option.group);
    if (!group) {
      group = { heading: option.group, items: [] };
      groups.push(group);
    }
    group.items.push({ option, index });
  });
  const optionId = (index: number) => `${listId}-${index}`;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Popover open={listOpen} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div
            ref={fieldRef}
            data-invalid={invalid || Boolean(error) || undefined}
            onMouseDown={(e) => {
              // A click on the field (not on a chip's ×) puts the caret in the input.
              if (e.target === e.currentTarget) {
                e.preventDefault();
                inputRef.current?.focus();
                setOpen(true);
              }
            }}
            className={cn(
              'flex min-h-10 w-full min-w-0 cursor-text flex-wrap items-center gap-1.5 rounded-xl border border-input bg-background py-1.5 pr-2 pl-1.5 transition-[color,box-shadow,border-color] hover:border-ring/50 dark:bg-input/30',
              'focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/15',
              'data-invalid:border-destructive data-invalid:ring-4 data-invalid:ring-destructive/15',
            )}
          >
            {values.length > 0 && (
              <ul className="contents" aria-label={ariaLabel}>
                {values.map((value) => (
                  <li
                    key={value}
                    className={cn(
                      'inline-flex h-7 items-center gap-1 rounded-lg bg-primary/10 pr-1 pl-2.5 text-xs text-primary',
                      mono && 'font-mono',
                    )}
                  >
                    {value}
                    <button
                      type="button"
                      aria-label={t('chips.remove', { value })}
                      onClick={() => onChange(values.filter((v) => v !== value))}
                      className="inline-flex size-5 items-center justify-center rounded-md outline-none hover:bg-primary/15 focus-visible:ring-4 focus-visible:ring-ring/20"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <input
              ref={inputRef}
              id={id}
              value={draft}
              role="combobox"
              aria-expanded={hasList ? listOpen : undefined}
              aria-controls={listOpen ? listId : undefined}
              aria-autocomplete={hasList ? 'list' : undefined}
              aria-activedescendant={listOpen && active >= 0 ? optionId(active) : undefined}
              placeholder={values.length ? undefined : placeholder}
              aria-label={id ? undefined : ariaLabel}
              aria-describedby={
                [describedBy, error ? errorId : ''].filter(Boolean).join(' ') || undefined
              }
              aria-invalid={invalid || Boolean(error) || undefined}
              autoComplete="off"
              spellCheck={false}
              className={cn(
                'h-7 min-w-24 flex-1 bg-transparent px-1 text-sm outline-none placeholder:font-sans placeholder:text-muted-foreground/70',
                mono && 'font-mono',
              )}
              onFocus={() => setOpen(true)}
              onClick={() => setOpen(true)}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(undefined);
                setActive(-1);
                setOpen(true);
              }}
              onKeyDown={onKeyDown}
              onBlur={() => {
                add(draft);
                setOpen(false);
              }}
            />
            {hasList && (
              <ChevronDown
                aria-hidden
                className={cn(
                  'size-4 shrink-0 opacity-60 transition-transform',
                  listOpen && 'rotate-180',
                )}
              />
            )}
          </div>
        </PopoverAnchor>
        <PopoverContent
          className="max-h-72 w-(--radix-popover-trigger-width) overflow-y-auto p-1"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (fieldRef.current?.contains(e.target as Node)) e.preventDefault();
          }}
          // The input keeps the focus: a click in the list must not blur it.
          onMouseDown={(e) => e.preventDefault()}
        >
          <ul id={listId} role="listbox" aria-label={ariaLabel} aria-multiselectable>
            {groups.map((group) => (
              <li key={group.heading ?? ''} role="presentation">
                {group.heading && (
                  <div className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                    {group.heading}
                  </div>
                )}
                <ul role="presentation">
                  {group.items.map(({ option, index }) => {
                    const selected = values.includes(option.value);
                    return (
                      <li
                        key={option.value}
                        id={optionId(index)}
                        role="option"
                        aria-selected={selected}
                        onClick={() => toggle(option.value)}
                        onMouseEnter={() => setActive(index)}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm',
                          index === active && 'bg-accent text-accent-foreground',
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'flex size-4 shrink-0 items-center justify-center rounded border border-input',
                            selected && 'border-primary bg-primary text-primary-foreground',
                          )}
                        >
                          {selected && <Check className="size-3" />}
                        </span>
                        <span className={cn('min-w-0 truncate', mono && 'font-mono text-xs')}>
                          {option.value}
                        </span>
                        {option.hint && (
                          <span className="ml-auto truncate pl-2 text-xs text-muted-foreground">
                            {option.hint}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
            {shown.length === 0 && !custom && (
              <li role="presentation" className="px-2 py-1.5 text-sm text-muted-foreground">
                {t('chips.nothing')}
              </li>
            )}
          </ul>
          {custom && (
            <button
              type="button"
              onClick={() => add(draft)}
              className="mt-1 flex w-full cursor-pointer items-center gap-2 rounded-lg border-t border-border px-2 py-1.5 text-left text-sm hover:bg-accent"
            >
              <Plus aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate">
                {t('chips.addCustom', { value: draft.trim() })}
              </span>
            </button>
          )}
        </PopoverContent>
      </Popover>
      {error && (
        <p id={errorId} role="alert" className="text-caption text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
