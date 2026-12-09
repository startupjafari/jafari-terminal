import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

import { cn } from '../../../shared/lib/utils';
import { Button } from '../../../shared/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../shared/ui/dropdown-menu';

export interface FilterOption {
  id: string;
  label: ReactNode;
  /** Plain text of the item (its accessible name when `label` is markup). */
  text: string;
  on: boolean;
  className?: string;
  icon?: ReactNode;
}

/**
 * A multi-choice filter of the log toolbar (levels, the tab's sources): one button as
 * high as the bar's other controls (`--h-control`) that says how much is shown
 * («Уровни 5/7»), and a menu of check items that stays open while they are toggled.
 * Replaces the second row of chips (UI v4: one bar, one control height).
 */
export function FilterMenu({
  label,
  icon,
  options,
  onToggle,
  onAll,
  allLabel,
}: {
  label: string;
  icon?: ReactNode;
  options: readonly FilterOption[];
  onToggle: (id: string) => void;
  onAll: () => void;
  allLabel: string;
}) {
  const on = options.filter((o) => o.on).length;
  const partial = on < options.length;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          aria-label={partial ? `${label}: ${on}/${options.length}` : label}
          className={cn('min-w-0 shrink', partial && 'bg-selection')}
        >
          {icon}
          <span className="min-w-0 truncate">{label}</span>
          {partial && (
            <span className="text-caption tabular-nums">{`${on}/${options.length}`}</span>
          )}
          <ChevronDown className="size-(--icon-sm) text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        {options.map((o) => (
          <DropdownMenuCheckboxItem
            key={o.id}
            checked={o.on}
            aria-label={o.text}
            // Several to toggle in a row: the menu stays open.
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={() => onToggle(o.id)}
            className={o.className}
          >
            {o.icon}
            {o.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!partial} onSelect={onAll}>
          {allLabel}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
