import { useEffect, useMemo, useRef, useState } from 'react';
import { Eraser, FilterX, RotateCcw, SearchX, TriangleAlert } from 'lucide-react';

import { Button, IconButton } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { formatChord, isMac } from '../../app/platform';
import {
  ACTIONS,
  chordOf,
  chordsOf,
  conflictFor,
  isRebound,
  validateChord,
  type ActionDef,
} from '../../app/shortcuts';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { EmptyState } from '../../shared/ui/empty-state';
import { takeHotkeysReveal, useShortcuts } from '../shortcuts/store';
import { normSearch, SearchField } from './controls';
import { GroupBlock, Section } from './SettingsView';

const ALL = '';
const GROUPS = [...new Set(ACTIONS.map((a) => a.group))];

/**
 * Chords that more than one action answers to under `value` — a binding
 * saved before a default changed, or edited by hand: the first action
 * listed wins, the others never fire. Each such action → the others on it.
 */
export function bindingConflicts(value: Record<string, string>): Map<string, ActionDef[]> {
  const byChord = new Map<string, ActionDef[]>();
  for (const a of ACTIONS)
    for (const c of chordsOf(a, value)) byChord.set(c, [...(byChord.get(c) ?? []), a]);
  const out = new Map<string, ActionDef[]>();
  for (const owners of byChord.values()) {
    if (owners.length < 2) continue;
    for (const a of owners) {
      const prev = out.get(a.id) ?? [];
      out.set(a.id, [...prev, ...owners.filter((o) => o.id !== a.id && !prev.includes(o))]);
    }
  }
  return out;
}

/**
 * Горячие клавиши as a table: every action with its chords, found by name,
 * category or keys, rebound in place. A new chord is refused if the shell
 * needs it or another action has it; chords already in conflict (from saved
 * settings) are marked on both rows.
 */
export function HotkeysSection({
  value,
  onChange,
}: {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}) {
  const [capturing, setCapturing] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState(ALL);
  // Keyboard users stay on the row they just changed.
  const refocus = (id: string) =>
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-rebind="${CSS.escape(id)}"]`)?.focus(),
    );
  // From `value` itself, so the table is right before the app re-reads settings.
  // A binding saved on another OS is ignored there (the default applies).
  const conflicts = useMemo(() => bindingConflicts(value), [value]);

  const assign = (a: ActionDef, chord: string | null) => {
    const next = { ...value };
    if (chord === a.chord) delete next[a.id];
    else next[a.id] = chord ?? 'none';
    onChange(next);
  };

  // «Изменить сочетания…» (Help → Сочетания клавиш): this section in view and
  // its first row focused, whether Settings were open or are only now loaded.
  const anchor = useRef<HTMLDivElement>(null);
  const reveal = useShortcuts((s) => s.revealHotkeys);
  useEffect(() => {
    if (!reveal || !takeHotkeysReveal()) return;
    const el = anchor.current;
    el?.scrollIntoView({ block: 'start' });
    el?.querySelector<HTMLElement>('[data-rebind]')?.focus({ preventScroll: true });
  }, [reveal]);

  const q = normSearch(query);
  const shown = ACTIONS.filter(
    (a) =>
      (group === ALL || a.group === group) &&
      (!q ||
        normSearch(
          `${a.label} ${a.group} ${chordsOf(a, value)
            .map((c) => `${formatChord(c)} ${c}`)
            .join(' ')}`,
        ).includes(q)),
  );
  const shownGroups = GROUPS.filter((g) => shown.some((a) => a.group === g));
  const rebound = ACTIONS.filter((a) => isRebound(a, value)).length;

  return (
    // Stable anchor: `#hotkeys` / `[data-section="hotkeys"]`.
    <div ref={anchor} id="hotkeys" data-section="hotkeys" className="scroll-mt-6">
      <Section
        title="Сочетания клавиш"
        subtitle={
          isMac
            ? 'Нажмите «Изменить», затем сочетание. Лучше всего с ⌘: он никогда не уходит в терминал. Без ⌘ нужен ⌃⇧, ⌃⌥ или ⌥ (не с буквой).'
            : 'Нажмите «Изменить», затем сочетание. Нужен Ctrl+Shift, Ctrl+Alt или Alt (не с буквой) — остальное нужно терминалу.'
        }
      >
        <GroupBlock className="flex flex-wrap items-center gap-2 py-3">
          <SearchField
            label="Найти действие или клавиши"
            value={query}
            onChange={setQuery}
            className="min-w-48 flex-1 basis-60"
          />
          <Choice
            label="Категория"
            className="w-52 max-w-full"
            value={group}
            onChange={setGroup}
            options={[
              { value: ALL, label: 'Все категории' },
              ...GROUPS.map((g) => ({ value: g, label: g })),
            ]}
          />
        </GroupBlock>
        {conflicts.size > 0 && (
          <GroupBlock className="flex items-start gap-2 bg-warning/10 text-caption text-warning">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              Одно сочетание назначено нескольким действиям — срабатывает только первое. Измените
              или уберите отмеченные сочетания.
            </span>
          </GroupBlock>
        )}
        {/* The table's header: what each column holds. */}
        <div
          aria-hidden
          className="flex h-(--h-table-header) items-center gap-2 bg-muted/40 px-4 text-caption font-medium text-muted-foreground"
        >
          <span className="flex-1">Действие</span>
          <span>Сочетание{rebound > 0 && ` · изменено: ${rebound}`}</span>
        </div>
        {shown.length === 0 ? (
          // Nothing by the search/category (the list itself is never empty): reset both.
          <EmptyState
            icon={<SearchX />}
            title="Ничего не найдено"
            fill={false}
            action={
              <Button
                icon={<FilterX size={16} />}
                onClick={() => {
                  setQuery('');
                  setGroup(ALL);
                }}
              >
                {t('ui4.logs.resetFilters')}
              </Button>
            }
          />
        ) : (
          shownGroups.map((g) => (
            <div key={g} className="flex flex-col">
              <p className="bg-muted/20 px-4 pt-3 pb-1 text-caption font-semibold text-muted-foreground">
                {g}
              </p>
              <ul className="flex flex-col pb-1" aria-label={g}>
                {shown
                  .filter((a) => a.group === g)
                  .map((a) => (
                    <HotkeyRow
                      key={a.id}
                      action={a}
                      value={value}
                      conflict={conflicts.get(a.id)}
                      capturing={capturing === a.id}
                      error={error?.id === a.id ? error.text : null}
                      onCapture={() => {
                        setError(null);
                        setCapturing(a.id);
                      }}
                      onCancel={() => {
                        setError(null);
                        setCapturing(null);
                      }}
                      onBlur={() => setCapturing(null)}
                      onError={(text) => setError({ id: a.id, text })}
                      onAssign={(chord) => {
                        setError(null);
                        setCapturing(null);
                        assign(a, chord);
                        if (chord) refocus(a.id);
                      }}
                      onReset={() => {
                        const next = { ...value };
                        delete next[a.id];
                        onChange(next);
                      }}
                    />
                  ))}
              </ul>
            </div>
          ))
        )}
      </Section>
    </div>
  );
}

function HotkeyRow({
  action: a,
  value,
  conflict,
  capturing,
  error,
  onCapture,
  onCancel,
  onBlur,
  onError,
  onAssign,
  onReset,
}: {
  action: ActionDef;
  value: Record<string, string>;
  conflict: ActionDef[] | undefined;
  capturing: boolean;
  error: string | null;
  onCapture: () => void;
  onCancel: () => void;
  onBlur: () => void;
  onError: (text: string) => void;
  onAssign: (chord: string | null) => void;
  onReset: () => void;
}) {
  const chords = chordsOf(a, value);
  const custom = isRebound(a, value);
  return (
    <li
      aria-label={a.label}
      data-setting={`hotkey:${a.id}`}
      // The name keeps 160 px; in a narrow window the chord and its buttons
      // go under it rather than squeezing it away.
      className="flex min-h-(--h-lg) flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1 text-body transition-colors hover:bg-muted/50 data-[found]:bg-primary/10"
    >
      <span className="min-w-40 flex-1 break-words">
        {a.label}
        {conflict && conflict.length > 0 && (
          <span className="mt-0.5 flex items-center gap-1 text-caption text-warning">
            <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
            Конфликт: {conflict.map((o) => `«${o.label}»`).join(', ')}
          </span>
        )}
      </span>
      {/* A list row: its field and buttons are row-sized (`--h-control-row`), all alike. */}
      <ControlSizeProvider size="sm">
        <span className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
          {capturing ? (
            <input
              autoFocus
              readOnly
              aria-label={`Новое сочетание для «${a.label}»`}
              placeholder="Нажмите сочетание… (Esc — отмена)"
              // Desktop focus: the field's own 2 px ring (styles/desktop.css), no halo.
              className="h-(--h-control-row) w-60 max-w-full rounded-md border border-ring bg-background px-2 text-body dark:bg-input/30"
              onBlur={onBlur}
              onKeyDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey)
                  return onCancel();
                const c = chordOf(e);
                if (!c) return;
                // The action's own defaults may always come back (Ctrl+W,
                // Ctrl+H… of ADR-0020 are refused only as new bindings of
                // anything else).
                const own = c === a.chord || a.also.includes(c);
                const bad = own ? null : validateChord(c);
                const owner = conflictFor(a.id, c, value);
                const shown = formatChord(c);
                if (bad) return onError(`${shown}: ${bad}`);
                if (owner) return onError(`${shown} уже занято: «${owner.label}»`);
                onAssign(c);
              }}
            />
          ) : (
            <span className="flex flex-wrap items-center justify-end gap-1">
              {(chords.length ? chords.map((c) => formatChord(c)) : ['не назначено']).map(
                (text) => (
                  <kbd
                    key={text}
                    className={cn(
                      'rounded-sm px-2 py-1 font-sans text-caption font-medium whitespace-nowrap ring-1',
                      conflict
                        ? 'bg-warning/10 text-warning ring-warning/40'
                        : custom
                          ? 'bg-primary/10 text-primary ring-primary/30'
                          : 'bg-muted text-muted-foreground ring-border',
                    )}
                  >
                    {text}
                  </kbd>
                ),
              )}
            </span>
          )}
          {/* Hierarchy (ADR-0035 §8): «Изменить» secondary with text, the rare ones as icons. */}
          <span className="flex items-center gap-1">
            <Button data-rebind={a.id} onClick={onCapture}>
              Изменить
            </Button>
            <IconButton
              label={t('settings.hotkeys.unbind', { action: a.label })}
              icon={<Eraser size={16} />}
              disabled={chords.length === 0}
              onClick={() => onAssign(null)}
            />
            <IconButton
              label={`Вернуть по умолчанию: ${a.label}`}
              icon={<RotateCcw size={16} />}
              disabled={!custom}
              onClick={onReset}
            />
          </span>
        </span>
      </ControlSizeProvider>
      {error && (
        <p role="alert" className="basis-full text-caption text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}
