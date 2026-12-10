import * as React from 'react';

import { cn } from '../lib/utils';

// Copied from StudentHub (shared/ui/code-input.tsx). A segmented code input: one cell
// per character, so the length of the code is visible at a glance (6 digits of TOTP).
//
// Own implementation rather than radix `unstable_OneTimePasswordField`: that primitive
// is marked unstable (breaking changes outside semver). No new dependency.

export type CodeAlphabet = 'numeric' | 'hex';

// What may be typed. hex: digits and A–F, upper-cased.
const PATTERN: Record<CodeAlphabet, RegExp> = {
  numeric: /[^0-9]/g,
  hex: /[^0-9a-fA-F]/g,
};

export interface CodeInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Number of cells = length of the code. */
  length: number;
  alphabet?: CodeAlphabet;
  /** Called once when the last character is entered (for auto-submit). */
  onComplete?: (value: string) => void;
  /** A visual gap every N cells: 3 → «000 000». */
  groupSize?: number;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  /** id of the first cell, so that <Label htmlFor> focuses the field. */
  id?: string;
  /** Accessible name of the cells («<name> 1/6»), usually the <Label> text. */
  'aria-label'?: string;
  /** Hint and error ids of the field (`Field`'s `describedBy`). */
  'aria-describedby'?: string;
  className?: string;
}

export function CodeInput({
  value,
  onChange,
  length,
  alphabet = 'numeric',
  onComplete,
  groupSize,
  disabled,
  invalid,
  autoFocus,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
  className,
}: CodeInputProps) {
  const refs = React.useRef<(HTMLInputElement | null)[]>([]);
  const chars = React.useMemo(
    () => normalize(value, alphabet, length).split(''),
    [value, alphabet, length],
  );

  // Auto-submit once per complete code: a re-render (or a failed check with the same
  // value) must not submit again.
  const completedRef = React.useRef<string | null>(null);

  function commit(next: string, focusIndex: number): void {
    const clean = normalize(next, alphabet, length);
    onChange(clean);
    focusCell(focusIndex);
    if (clean.length === length && completedRef.current !== clean) {
      completedRef.current = clean;
      onComplete?.(clean);
    }
    if (clean.length < length) completedRef.current = null;
  }

  function focusCell(index: number): void {
    const target = refs.current[Math.max(0, Math.min(length - 1, index))];
    target?.focus();
    target?.select();
  }

  // Typing into a cell. Autofill (password manager, OS) puts the whole code into one
  // cell at once: it is spread over the cells from the current one.
  function handleChange(index: number, raw: string): void {
    const typed = raw.replace(PATTERN[alphabet], '');
    if (!typed) return;
    const upper = alphabet === 'hex' ? typed.toUpperCase() : typed;
    const head = chars.slice(0, index).join('');
    commit(head + upper, index + upper.length);
  }

  function handleKeyDown(index: number, e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (chars[index]) {
        // The cell has a character: clear it, stay here.
        const next = [...chars];
        next[index] = '';
        commit(next.join('').slice(0, index), index);
      } else {
        // The cell is empty: clear the previous one and move left.
        commit(chars.slice(0, Math.max(0, index - 1)).join(''), index - 1);
      }
      return;
    }
    if (e.key === 'Delete') {
      e.preventDefault();
      commit(chars.slice(0, index).join(''), index);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusCell(index - 1);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusCell(index + 1);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      focusCell(0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      focusCell(chars.length);
    }
  }

  function handlePaste(index: number, e: React.ClipboardEvent<HTMLInputElement>): void {
    e.preventDefault();
    // Pasted codes often carry spaces or dashes: drop the separators.
    const pasted = e.clipboardData.getData('text').replace(PATTERN[alphabet], '');
    if (!pasted) return;
    const upper = alphabet === 'hex' ? pasted.toUpperCase() : pasted;
    const head = chars.slice(0, index).join('');
    commit(head + upper, index + upper.length);
  }

  return (
    <div
      role="group"
      aria-describedby={describedBy}
      className={cn('flex items-center gap-1.5 sm:gap-2', className)}
    >
      {Array.from({ length }, (_, i) => (
        <React.Fragment key={i}>
          {/* The gap between groups: «000 000». Visual only. */}
          {groupSize && i > 0 && i % groupSize === 0 && (
            <span aria-hidden className="w-1.5 shrink-0 sm:w-2.5" />
          )}
          <input
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={i === 0 ? id : undefined}
            // One autofill slot for the whole group, otherwise the browser offers it
            // in every cell.
            autoComplete={i === 0 ? 'one-time-code' : 'off'}
            autoFocus={autoFocus && i === 0}
            disabled={disabled}
            // A hex code has letters: the numeric keyboard only for numeric codes.
            inputMode={alphabet === 'numeric' ? 'numeric' : 'text'}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            // No maxLength=1: autofill of the whole string must reach onChange, where
            // it is spread over the cells.
            value={chars[i] ?? ''}
            aria-label={`${ariaLabel ?? ''} ${i + 1}/${length}`.trim()}
            aria-invalid={invalid || undefined}
            onChange={(e) => handleChange(i, e.target.value)}
            onKeyDown={(e) => handleKeyDown(i, e)}
            onPaste={(e) => handlePaste(i, e)}
            onFocus={(e) => e.currentTarget.select()}
            className={cn(
              // The Input geometry (rounded-xl, border-input, blue focus), but square,
              // the character centred. flex-1 + min-w-0: the cells share the width.
              'h-12 min-w-0 flex-1 rounded-xl border border-input bg-background text-center text-lg font-semibold tabular-nums transition-[color,box-shadow,border-color] outline-none',
              'hover:border-ring/50 focus-visible:border-ring focus-visible:ring-4 focus-visible:ring-ring/15',
              'disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
              'aria-invalid:border-destructive aria-invalid:ring-4 aria-invalid:ring-destructive/15',
              'sm:h-14 sm:text-xl dark:bg-input/30 dark:disabled:bg-input/60',
              // A filled cell has a stronger border: the progress is visible.
              chars[i] && 'border-ring/60',
            )}
          />
        </React.Fragment>
      ))}
    </div>
  );
}

function normalize(raw: string, alphabet: CodeAlphabet, length: number): string {
  const clean = raw.replace(PATTERN[alphabet], '').slice(0, length);
  return alphabet === 'hex' ? clean.toUpperCase() : clean;
}
