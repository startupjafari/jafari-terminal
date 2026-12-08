import { useEffect, useId, useState, type ReactNode } from 'react';
import { SearchX } from 'lucide-react';

import { OS } from '../../app/platform';
import { currentBindings, useBindings } from '../../app/shortcuts';
import { Dialog, DialogActions } from '../../components/Dialog';
import { EmptyState } from '../../shared/ui/empty-state';
import { SearchInput } from '../../shared/ui/search-input';
import { commandGroups, filterGroups, fixedGroups, type ShortcutGroup } from './groups';
import { closeShortcuts, editShortcuts, shortcutsClosed, useShortcuts } from './store';

/**
 * «Сочетания клавиш» (Help menu, Ctrl+? as GNOME's shortcuts window): every
 * command with a chord, grouped like the menu, then the fixed keys of the tab
 * strip, the SFTP panels and dialogs. Typing filters by name or chord. Follows
 * custom bindings while open. «Изменить сочетания…» leads to Settings.
 */
export function ShortcutsDialog() {
  const open = useShortcuts((s) => s.open);
  return (
    <Dialog
      open={open}
      title="Сочетания клавиш"
      onClose={closeShortcuts}
      width={720}
      footer={
        <DialogActions
          // A reference window: Enter in the search field must not leave it.
          primary={{ label: 'Изменить сочетания…', onClick: editShortcuts, isDefault: false }}
          cancel={{ label: 'Закрыть', onClick: closeShortcuts }}
        />
      }
    >
      <ShortcutsBody />
    </Dialog>
  );
}

function ShortcutsBody() {
  useBindings();
  const [query, setQuery] = useState('');
  const commands = filterGroups(commandGroups(OS, currentBindings()), query);
  const fixed = filterGroups(fixedGroups(OS), query);

  // Mounted only while the dialog is: once it is gone and Radix has put focus
  // back (its own setTimeout, scheduled before this one), Settings may open.
  useEffect(
    () => () => {
      setTimeout(shortcutsClosed, 0);
    },
    [],
  );

  return (
    <div className="flex flex-col gap-4">
      <SearchInput
        aria-label="Поиск сочетаний"
        placeholder="Поиск: команда или клавиши"
        className="w-full"
        value={query}
        onValueChange={setQuery}
      />
      <div className="-mr-2 max-h-[min(60vh,34rem)] overflow-y-auto pr-2">
        {commands.length === 0 && fixed.length === 0 ? (
          <div role="status">
            <EmptyState fill={false} icon={<SearchX />} title="Ничего не найдено" />
          </div>
        ) : (
          <>
            <Columns groups={commands} />
            {fixed.length > 0 && (
              <div className={commands.length > 0 ? 'mt-2 border-t border-border pt-4' : ''}>
                <p className="mb-3 text-caption text-muted-foreground">
                  Постоянные клавиши — не переназначаются
                </p>
                <Columns groups={fixed} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Columns({ groups }: { groups: ShortcutGroup[] }) {
  return (
    <div className="gap-x-8 sm:columns-2">
      {groups.map((g) => (
        <Group key={g.title} group={g} />
      ))}
    </div>
  );
}

function Group({ group }: { group: ShortcutGroup }) {
  const id = useId();
  return (
    <div className="mb-4 break-inside-avoid">
      <h3
        id={id}
        className="mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase"
      >
        {group.title}
      </h3>
      <ul aria-labelledby={id} className="flex flex-col">
        {group.rows.map((r) => (
          <li
            key={r.id}
            data-shortcut={r.id}
            className="flex items-baseline justify-between gap-3 py-1 text-body"
          >
            <span className="min-w-0">{r.label}</span>
            <span className="flex shrink-0 flex-wrap justify-end gap-1">
              {r.keys.map((k) => (
                <Kbd key={k}>{k}</Kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-sm bg-muted px-2 py-1 font-sans text-caption font-medium text-muted-foreground ring-1 ring-border">
      {children}
    </kbd>
  );
}
