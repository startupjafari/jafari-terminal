import { cn } from '../lib/utils';

// StudentHub's switch (account-settings panels): an on/off setting that applies at
// once. `role="switch"` with `aria-checked`; 44×24 with a 20 px knob. The «off» track
// is `--input` (the field-border tone, ≥ 3:1 to the page, WCAG 1.4.11): on `--muted`
// an off switch could not be told from the background in the light theme.
export function ToggleSwitch({
  checked,
  onChange,
  disabled,
  label,
  id,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  /** Accessible name; omit when a `<label htmlFor={id}>` names the switch. */
  label?: string;
  id?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full px-0.5 transition-colors outline-none focus-visible:ring-4 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-primary hover:bg-primary/90' : 'bg-input hover:bg-input/85',
      )}
    >
      <span
        className={cn(
          'size-5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none',
          checked && 'translate-x-5',
        )}
      />
    </button>
  );
}

/** The kit's name for the same control. */
export { ToggleSwitch as Switch };
