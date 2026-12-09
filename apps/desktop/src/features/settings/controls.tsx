import { Minus, Plus, Search, X } from 'lucide-react';
import { useState } from 'react';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { Row } from './SettingsView';

/**
 * The Settings window's controls beside `Row`: every one as high as a form
 * field (`--h-control`), so a row's control lines up with the next row's. Lists
 * and text fields take `CONTROL_WIDTH`, so their right edges line up too.
 */
export const CONTROL_WIDTH = 'w-60 max-w-full';

export function NumberInput({
  label,
  value,
  min,
  max,
  step = 1,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onCommit: (v: number) => void;
}) {
  // null = show the stored value; a string = the user is editing.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Math.round(Number(draft));
    setDraft(null);
    if (!Number.isFinite(n) || draft.trim() === '') return;
    const clamped = Math.min(max, Math.max(min, n));
    if (clamped !== value) onCommit(clamped);
  };
  const shown = draft ?? String(value);
  const stepBy = (dir: 1 | -1) => {
    const base = Number(draft ?? value);
    const next = Math.min(max, Math.max(min, (Number.isFinite(base) ? base : value) + dir * step));
    setDraft(null);
    if (next !== value) onCommit(next);
  };
  return (
    // A form field's height (`--h-control`); focus is one 2 px ring around the
    // whole stepper (its input draws none), as the desktop fields have.
    <div className="flex h-(--h-control) shrink-0 items-center rounded-lg border border-input bg-background transition-colors focus-within:border-ring focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-ring hover:border-ring/50 dark:bg-input/30">
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${label}: меньше`}
        disabled={value <= min}
        onClick={() => stepBy(-1)}
        className="flex h-full w-8 items-center justify-center rounded-l-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
      >
        <Minus className="size-(--icon)" />
      </button>
      <input
        aria-label={label}
        inputMode="numeric"
        className="h-full w-16 bg-transparent text-center text-body tabular-nums outline-none"
        value={shown}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            stepBy(1);
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            stepBy(-1);
          }
        }}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${label}: больше`}
        disabled={value >= max}
        onClick={() => stepBy(1)}
        className="flex h-full w-8 items-center justify-center rounded-r-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
      >
        <Plus className="size-(--icon)" />
      </button>
    </div>
  );
}

/** A setting that is on or off: its row with a switch on the right. */
export function Toggle({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  /** Search target id (`SETTINGS_INDEX`). */
  id?: string;
  label: string;
  hint?: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row id={id} label={label} hint={hint}>
      <ToggleSwitch label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </Row>
  );
}

/**
 * A problem said plainly, with the system's own words one click away: the
 * technical text (an OS error, a path, a code) stays out of the way but is
 * there to copy into a bug report.
 */
export function ErrorNote({
  message,
  detail,
  tone = 'muted',
}: {
  message: React.ReactNode;
  /** The raw error; omitted or empty — no «Подробности». */
  detail?: string | null;
  tone?: 'muted' | 'destructive';
}) {
  return (
    <span className="flex flex-col gap-1">
      <span className={tone === 'destructive' ? 'text-destructive' : undefined}>{message}</span>
      {detail ? (
        <details className="group text-caption text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            {t('settings.problem.details')}
          </summary>
          <code className="mt-1 block rounded-md bg-muted px-2 py-1.5 font-mono break-all whitespace-pre-wrap select-text">
            {detail}
          </code>
        </details>
      ) : null}
    </span>
  );
}

/**
 * A search field of the Settings window (the sidebar's search, a pane's
 * list filter): a field's height (`--h-control`), the magnifier inside, Esc
 * clears it; with `clearLabel` a × button clears it too.
 */
export function SearchField({
  label,
  placeholder,
  value,
  onChange,
  onKeyDown,
  inputRef,
  clearLabel,
  className,
}: {
  /** Accessible name; the placeholder too unless `placeholder` is given. */
  label: string;
  placeholder?: string;
  value: string;
  onChange: (v: string) => void;
  /** Keys besides Esc (Enter, arrows); called first, may `preventDefault`. */
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  inputRef?: React.Ref<HTMLInputElement>;
  clearLabel?: string;
  className?: string;
}) {
  return (
    <label
      className={cn(
        'flex h-(--h-control) items-center gap-2 rounded-lg border border-input bg-background px-2.5 transition-colors focus-within:border-ring hover:border-ring/50 dark:bg-input/30',
        className ?? CONTROL_WIDTH,
      )}
    >
      <Search aria-hidden className="size-(--icon) shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        type="search"
        aria-label={label}
        placeholder={placeholder ?? label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange('');
          }
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-muted-foreground/70 [&::-webkit-search-cancel-button]:hidden"
      />
      {clearLabel && value && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => onChange('')}
          className="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      )}
    </label>
  );
}

/** Case and «ё» do not matter to a pane's filter. */
export const normSearch = (s: string) => s.toLowerCase().replaceAll('ё', 'е').trim();
