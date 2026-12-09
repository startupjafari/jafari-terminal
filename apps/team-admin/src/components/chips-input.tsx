import { useId, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Input } from '../ui/input';

/**
 * A list of short values (principals, CIDRs, IdP groups) edited as chips:
 * type and press Enter or comma to add, Backspace in the empty field or the
 * chip's × to remove. `suggestions` feed a native datalist. `validate`
 * returns an error text for a value that must not be added.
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
  suggestions?: readonly string[];
  validate?: (value: string) => string | undefined;
  ariaLabel?: string;
  describedBy?: string;
  invalid?: boolean;
  mono?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string>();
  const listId = useId();
  const errorId = useId();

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
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      if (draft.trim()) {
        e.preventDefault();
        add(draft);
      } else if (e.key === ',') {
        e.preventDefault();
      }
    } else if (e.key === 'Backspace' && draft === '' && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  const remaining = suggestions?.filter((s) => !values.includes(s)) ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label={ariaLabel}>
          {values.map((value) => (
            <li
              key={value}
              className={cn(
                'inline-flex h-(--h-xs) items-center gap-1 rounded-sm bg-muted pr-0.5 pl-2 text-caption',
                mono && 'font-mono',
              )}
            >
              {value}
              <button
                type="button"
                aria-label={t('chips.remove', { value })}
                onClick={() => onChange(values.filter((v) => v !== value))}
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        id={id}
        value={draft}
        list={remaining.length ? listId : undefined}
        placeholder={placeholder}
        aria-label={id ? undefined : ariaLabel}
        aria-describedby={
          [describedBy, error ? errorId : ''].filter(Boolean).join(' ') || undefined
        }
        aria-invalid={invalid || Boolean(error) || undefined}
        autoComplete="off"
        spellCheck={false}
        className={cn(mono && 'font-mono')}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(undefined);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => add(draft)}
      />
      {remaining.length > 0 && (
        <datalist id={listId}>
          {remaining.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-caption text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
