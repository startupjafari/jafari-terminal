import { useEffect, useRef, useState } from 'react';

import {
  closePageMenu,
  notePointerDown,
  notePointerUp,
  run,
  swallowNextOpen,
  usePageMenu,
  type CtxCommand,
  type CtxItem,
  type CtxLeaf,
  type PageMenu,
} from '../app/contextMenu';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../shared/ui/dropdown-menu';

/**
 * Context menus drawn in the page (Windows and Linux, see `app/contextMenu.ts`): one at a
 * time, at the point `showContextMenu` was given. Mounted once per window root
 * (main.tsx). Closes on a click elsewhere, Esc, or a second click on the button
 * that opened it; focus then goes back to where it was, and the chosen command
 * runs after that (so a dialog or field it opens keeps the focus).
 */
export function ContextMenuHost() {
  const menu = usePageMenu((s) => s.menu);
  useEffect(() => {
    // Capture phase: before the press moves focus to what was pressed.
    const down = (e: PointerEvent) => notePointerDown(e);
    const up = () => notePointerUp();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', up);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', up);
    };
  }, []);
  return menu ? <OpenMenu key={menu.seq} menu={menu} /> : null;
}

type Entry = CtxCommand | 'separator' | { label: string; items: readonly CtxLeaf[] };

const isCommand = (e: Entry): e is CtxCommand => e !== 'separator' && 'action' in e;

/** Drops hidden entries and separators at either end or next to another one. */
function tidy<T extends Entry>(items: readonly (T | false | null | undefined)[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    if (!item) continue;
    if (item === 'separator' && (out.length === 0 || out[out.length - 1] === 'separator')) continue;
    if (item !== 'separator' && !isCommand(item) && tidy(item.items).length === 0) continue;
    out.push(item);
  }
  while (out.length && out[out.length - 1] === 'separator') out.pop();
  return out;
}

function OpenMenu({ menu }: { menu: PageMenu }) {
  const [open, setOpen] = useState(true);
  const chosen = useRef<(() => unknown) | null>(null);

  const finish = () => {
    const action = chosen.current;
    chosen.current = null;
    // A right click elsewhere already opened the next menu: it keeps the focus.
    const now = usePageMenu.getState().menu;
    if (!now || now.seq === menu.seq) {
      const back = menu.restore;
      if (back?.isConnected) back.focus({ preventScroll: true });
      closePageMenu(menu.seq);
    }
    if (action) run(action);
  };

  return (
    <DropdownMenu open={open} onOpenChange={(o) => !o && setOpen(false)} modal={false}>
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden
          tabIndex={-1}
          style={{ position: 'fixed', left: menu.at.x, top: menu.at.y, width: 0, height: 0 }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label="Контекстное меню"
        side="bottom"
        align="start"
        sideOffset={0}
        collisionPadding={8}
        className="min-w-48"
        onPointerDownOutside={(e) => {
          const target = e.target;
          if (menu.source && target instanceof Node && menu.source.contains(target))
            swallowNextOpen(menu.source);
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          finish();
        }}
      >
        <Items items={menu.items} onPick={(action) => (chosen.current = action)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Items({
  items,
  onPick,
}: {
  items: readonly (CtxItem | CtxLeaf)[];
  onPick: (action: () => unknown) => void;
}) {
  const entries = tidy(items as readonly (Entry | false | null | undefined)[]);
  // Plain items line up with check items when a list has both.
  const inset = entries.some((e) => isCommand(e) && e.checked !== undefined);
  return entries.map((e, i) => {
    if (e === 'separator') return <DropdownMenuSeparator key={`sep-${i}`} />;
    if (!isCommand(e))
      return (
        <DropdownMenuSub key={`sub-${i}`}>
          <DropdownMenuSubTrigger inset={inset}>{e.label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-40">
            <Items items={e.items} onPick={onPick} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      );
    const common = {
      disabled: e.enabled === false,
      onSelect: () => onPick(e.action),
    };
    const label = <span className="min-w-0 flex-1 truncate">{e.label}</span>;
    return e.checked !== undefined ? (
      <DropdownMenuCheckboxItem key={`cmd-${i}`} checked={e.checked} {...common}>
        {label}
      </DropdownMenuCheckboxItem>
    ) : (
      <DropdownMenuItem key={`cmd-${i}`} inset={inset} {...common}>
        {label}
      </DropdownMenuItem>
    );
  });
}
