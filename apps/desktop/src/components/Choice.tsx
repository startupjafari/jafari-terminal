import type { ReactNode } from 'react';

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../shared/ui/select';
import type { ControlSize } from '../shared/ui/control-size';

/** Radix forbids an empty item value; Jafari Terminal uses '' for "none / default". */
const EMPTY = '__jafari_terminal_empty__';

export interface ChoiceOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

/**
 * A single choice from a short list on StudentHub's Select (Radix): the same
 * trigger as an input, a rounded popover, a check on the chosen item. Without
 * `size` it takes the area's control height (`--h-control`, as `TextInput` and the
 * buttons beside it; the row's inside `ControlSizeProvider size="sm"`).
 */
export function Choice<T extends string>({
  value,
  onChange,
  options,
  label,
  id,
  size,
  className,
  disabled,
  placeholder,
}: {
  value: T;
  onChange: (value: T) => void;
  options: ChoiceOption<T>[];
  /** Accessible name when no <label htmlFor={id}> names it. */
  label?: string;
  id?: string;
  size?: ControlSize;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
}) {
  const toKit = (v: string) => (v === '' ? EMPTY : v);
  const fromKit = (v: string) => (v === EMPTY ? '' : v) as T;
  return (
    <Select value={toKit(value)} onValueChange={(v) => onChange(fromKit(v))} disabled={disabled}>
      <SelectTrigger id={id} aria-label={label} size={size} className={className}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={toKit(o.value)} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
