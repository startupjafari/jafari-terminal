import { Check } from 'lucide-react';

import { cn } from '../lib/utils';

export interface StepperStep {
  id: string;
  label: string;
}

/**
 * StudentHub step indicator for wizards: done steps carry a check, the current one is
 * highlighted. Steps are columns of equal width with the circle in the middle and the
 * label under it, so the first and the last step stand at the same distance from the
 * edges and the ladder fills the whole width of its container.
 *
 * `current` — the highlighted step; `done` — how many steps are passed (default =
 * `current`). `onStepClick` makes passed steps and the current one clickable.
 */
export function Stepper({
  steps,
  current,
  done,
  onStepClick,
  className,
}: {
  steps: readonly StepperStep[];
  current: number;
  done?: number;
  onStepClick?: (index: number) => void;
  className?: string;
}) {
  const doneCount = done ?? current;
  return (
    <ol data-slot="stepper" className={cn('flex w-full', className)}>
      {steps.map((s, i) => {
        const isDone = i < doneCount;
        const isActive = i === current;
        const clickable = !!onStepClick && i <= doneCount;
        return (
          <li key={s.id} className="flex min-w-0 flex-1">
            <button
              type="button"
              disabled={!clickable}
              aria-current={isActive ? 'step' : undefined}
              onClick={() => clickable && onStepClick?.(i)}
              className={cn(
                'group flex w-full min-w-0 flex-col items-center gap-1.5 rounded-lg outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
                clickable ? 'cursor-pointer' : 'cursor-default',
              )}
            >
              <span className="flex w-full items-center gap-2">
                {/* The line to the neighbour: the outer steps have none outwards, but the
                    room is kept — otherwise the circle would leave the column's centre. */}
                <span
                  className={cn(
                    'h-px flex-1',
                    i === 0 ? 'invisible' : i <= doneCount ? 'bg-primary/40' : 'bg-border',
                  )}
                  aria-hidden
                />
                <span
                  className={cn(
                    'flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums transition-shadow',
                    isActive
                      ? 'bg-primary text-primary-foreground'
                      : isDone
                        ? 'bg-primary/15 text-primary'
                        : 'bg-muted text-muted-foreground',
                    clickable && !isActive && 'group-hover:ring-2 group-hover:ring-primary/30',
                  )}
                >
                  {isDone && !isActive ? <Check className="size-3.5" aria-hidden /> : i + 1}
                </span>
                <span
                  className={cn(
                    'h-px flex-1',
                    i === steps.length - 1
                      ? 'invisible'
                      : i < doneCount
                        ? 'bg-primary/40'
                        : 'bg-border',
                  )}
                  aria-hidden
                />
              </span>
              <span
                className={cn(
                  'max-w-full px-1 text-center text-sm font-medium break-words',
                  isActive ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                {s.label}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
