import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { MoreHorizontal } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu';
import { IconButton, type IconButtonVariant } from './icon-button';

/** Buttons and links a toolbar moves focus between with ←/→ (fields keep their arrows). */
const ARROW_TARGETS = 'button:not(:disabled), [role="button"], a[href]';

/**
 * A secondary toolbar of a page or section (`role="toolbar"`): one row, `--h-toolbar`
 * tall (40 px = `--h-control` 32 + 4 px above and below; 48 in the comfortable density),
 * side padding `--pad-x`, a bottom rule. Every control in it — Button, IconButton,
 * SearchInput, Select, SegmentedTabs, the «…» of ToolbarActions — is `--h-control` tall
 * without a `size` prop, centred with equal space above and below. It never wraps and never
 * scrolls: put the clip-prone buttons into `ToolbarActions`, which folds what does not
 * fit into a «…» menu. ←/→ move between its buttons (Home/End — first/last); Tab still
 * reaches every control.
 *
 * `bordered={false}` — no bottom rule (a toolbar inside a card header).
 */
export function Toolbar({
  label,
  bordered = true,
  className,
  children,
  onKeyDown,
  ...rest
}: ComponentProps<'div'> & { label: string; bordered?: boolean }) {
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const target = e.target as HTMLElement;
    if (!target.matches(ARROW_TARGETS)) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(ARROW_TARGETS)];
    const at = items.indexOf(target);
    if (at < 0 || items.length < 2) return;
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : (at + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    e.preventDefault();
    items[next]?.focus();
  };
  return (
    <div
      role="toolbar"
      aria-label={label}
      aria-orientation="horizontal"
      data-slot="toolbar"
      onKeyDown={handleKeyDown}
      className={cn(
        'flex h-(--h-toolbar) min-w-0 shrink-0 items-center gap-2 overflow-hidden px-(--pad-x)',
        bordered && 'border-b border-border',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/** Controls that belong together (view switch, filters); kept on one line. */
export function ToolbarGroup({ className, ...rest }: ComponentProps<'div'>) {
  return (
    <div
      role="group"
      data-slot="toolbar-group"
      className={cn('flex shrink-0 items-center gap-1', className)}
      {...rest}
    />
  );
}

/** A thin vertical rule between groups. */
export function ToolbarSeparator({ className }: { className?: string }) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      data-slot="toolbar-separator"
      className={cn('h-(--icon-lg) w-px shrink-0 bg-border', className)}
    />
  );
}

/** Pushes what follows to the right edge. */
export function ToolbarSpacer() {
  return <div aria-hidden data-slot="toolbar-spacer" className="min-w-0 flex-1" />;
}

export interface ToolbarAction {
  /** Stable id (also the React key). */
  id: string;
  /** The button text; for `iconOnly` — its tooltip and aria-label. Also the menu item text. */
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** Busy: spinner, disabled (the menu item is disabled). */
  busy?: boolean;
  /** Toggle state (aria-pressed); shown as a check-less tint in the bar. */
  pressed?: boolean;
  /** Draw as an icon button (needs `icon`). */
  iconOnly?: boolean;
  /** `secondary` (outlined) by default; `danger` also reddens the menu item. */
  variant?: IconButtonVariant;
  shortcut?: string;
  /** Start a new group: a separator before it (in the bar and in the menu). */
  separatorBefore?: boolean;
  /** Never folded into «…» (the main action); keep these few and first. */
  pinned?: boolean;
}

/** How many leading actions fit into `room` px, the «…» button taking `more` px when some do not. */
export function fitActions(
  widths: readonly number[],
  room: number,
  more: number,
  gap: number,
  pinned: readonly boolean[] = [],
): number {
  const total = widths.reduce((s, w, i) => s + w + (i > 0 ? gap : 0), 0);
  if (room <= 0 || total <= room) return widths.length;
  let used = more;
  let n = 0;
  for (; n < widths.length; n++) {
    const w = widths[n]! + gap;
    if (used + w > room && !pinned[n]) break;
    used += w;
  }
  return n;
}

const KIT_VARIANT = {
  primary: 'default',
  secondary: 'outline',
  ghost: 'ghost',
  danger: 'destructive',
} as const;

/**
 * A row of toolbar buttons that never clips: the actions that do not fit the width
 * left to it move, from the end, into a «…» menu (keyboard: Enter/↓ opens it). Widths
 * are measured once per set of actions (labels), then only the container width is
 * watched — resizing does not re-render every button.
 *
 * Put it into `Toolbar` (it takes the free width: `flex-1`), or anywhere with a width.
 * `align="end"` — right-aligned row (actions at the right edge of a header).
 */
export function ToolbarActions({
  actions,
  align = 'start',
  className,
}: {
  actions: readonly ToolbarAction[];
  align?: 'start' | 'end';
  className?: string;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const widths = useRef<number[]>([]);
  const [visible, setVisible] = useState(actions.length);
  const signature = actions
    .map((a) => `${a.id}:${a.label}:${a.iconOnly ? 1 : 0}:${a.separatorBefore ? 1 : 0}`)
    .join('|');

  const recount = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const room = el.clientWidth;
    const more =
      el.querySelector<HTMLElement>('[data-toolbar-more]')?.offsetWidth ||
      parseFloat(getComputedStyle(el).getPropertyValue('--h-control')) ||
      32;
    const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
    const pinned = actions.map((a) => !!a.pinned);
    setVisible(fitActions(widths.current, room, more, gap, pinned));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` covers what matters
  }, [signature]);

  // A new set of actions: show all once, measure each, then fold.
  const [measuring, setMeasuring] = useState(true);
  useLayoutEffect(() => {
    setMeasuring(true);
  }, [signature]);
  useLayoutEffect(() => {
    if (!measuring) return;
    const el = box.current;
    if (!el) return;
    widths.current = [...el.querySelectorAll<HTMLElement>('[data-toolbar-item]')].map(
      (n) => n.offsetWidth,
    );
    setMeasuring(false);
    recount();
  }, [measuring, recount]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recount());
    ro.observe(el);
    return () => ro.disconnect();
  }, [recount]);

  const shown = measuring ? actions.length : Math.min(visible, actions.length);
  const folded = actions.slice(shown);

  return (
    <div
      ref={box}
      data-toolbar-actions=""
      className={cn(
        'flex min-w-0 flex-1 items-center gap-1 overflow-hidden',
        align === 'end' && 'justify-end',
        className,
      )}
    >
      {actions.slice(0, shown).map((a) => (
        <div key={a.id} data-toolbar-item="" className="flex shrink-0 items-center gap-1">
          {a.separatorBefore && <ToolbarSeparator className="mx-1" />}
          {a.iconOnly && a.icon ? (
            <IconButton
              label={a.label}
              icon={a.icon}
              shortcut={a.shortcut}
              variant={a.variant ?? 'ghost'}
              pressed={a.pressed}
              busy={a.busy}
              disabled={a.disabled}
              onClick={a.onSelect}
            />
          ) : (
            <Button
              // No size: the bar's `--h-control`, as the search field and filters beside it.
              variant={KIT_VARIANT[a.variant ?? 'secondary']}
              loading={a.busy}
              disabled={a.disabled}
              aria-pressed={a.pressed}
              title={a.shortcut ? `${a.label} (${a.shortcut})` : undefined}
              onClick={a.onSelect}
              className={cn(a.pressed && 'bg-selection')}
            >
              {a.icon}
              {a.label}
            </Button>
          )}
        </div>
      ))}
      {folded.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              data-toolbar-more=""
              label={t('ui.toolbar.more')}
              icon={<MoreHorizontal />}
              className="shrink-0"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            {folded.map((a, i) => (
              <ToolbarMenuItem key={a.id} action={a} first={i === 0} />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function ToolbarMenuItem({ action: a, first }: { action: ToolbarAction; first: boolean }) {
  return (
    <>
      {a.separatorBefore && !first && <DropdownMenuSeparator />}
      <DropdownMenuItem
        disabled={a.disabled || a.busy}
        variant={a.variant === 'danger' ? 'destructive' : 'default'}
        onSelect={() => a.onSelect()}
      >
        {a.icon ?? <span className="size-(--icon)" aria-hidden />}
        <span className="flex-1 truncate">{a.label}</span>
        {a.pressed && <span className="size-2 rounded-full bg-primary" aria-hidden />}
        {a.shortcut && <span className="text-caption text-muted-foreground">{a.shortcut}</span>}
      </DropdownMenuItem>
    </>
  );
}
