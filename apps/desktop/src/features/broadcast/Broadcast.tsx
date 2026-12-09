import { useState } from 'react';
import { Radio, X } from 'lucide-react';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { useBroadcast } from '../../stores/broadcast';
import { useLayout } from '../../stores/layout';
import { sessionTitle, useSessions } from '../../stores/sessions';
import { tabPanes } from '../workspace/layout';
import { tabTitle } from '../workspace/titles';
import { Checkbox } from '../../shared/ui/checkbox';
import { EmptyState } from '../../shared/ui/empty-state';

/** Explicit selection of the sessions that receive broadcast input. */
export function BroadcastDialog() {
  const { picking, setPicking } = useBroadcast();
  return (
    <Dialog
      open={picking}
      title="Broadcast — ввод в несколько сессий"
      onClose={() => setPicking(false)}
      width={500}
    >
      {picking && <Picker />}
    </Dialog>
  );
}

function Picker() {
  const { ids, enable, disable, setPicking } = useBroadcast();
  const sessions = useSessions((s) => s.sessions);
  const layout = useLayout((s) => s.layout);
  // Where each session is on screen, in screen order.
  const where: Record<string, { label: string; order: number }> = {};
  let order = 0;
  layout.tabs.forEach((t, ti) => {
    const ids = tabPanes(t);
    ids.forEach((p, pi) => {
      const sid = layout.panes[p]?.sessionId;
      if (sid)
        where[sid] = {
          label: `Вкладка ${ti + 1}${ids.length > 1 ? ` · панель ${pi + 1} из ${ids.length}` : ''} — ${tabTitle(layout, t)}`,
          order: order++,
        };
    });
  });
  const live = Object.values(sessions)
    .filter((s) => s.state === 'connected')
    .sort((a, b) => (where[a.id]?.order ?? 1e9) - (where[b.id]?.order ?? 1e9));
  const [chosen, setChosen] = useState<string[]>(ids.filter((id) => sessions[id]));
  const toggle = (id: string) =>
    setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  return (
    <div className="flex flex-col gap-3 text-body">
      <p className="text-muted-foreground">
        Всё, что вы напечатаете в <b>любой</b> из выбранных сессий, уйдёт во <b>все</b> выбранные —
        включая Enter, Ctrl+C и вставки. Сниппеты тоже. Остальные сессии ничего не получат.
      </p>
      {live.length < 2 ? (
        <EmptyState
          fill={false}
          bordered
          icon={<Radio />}
          title="Нужно хотя бы две подключённые сессии."
        />
      ) : (
        // Rows edge to edge in one framed list, like a table's (no gaps, no rounding).
        <ul
          className="flex max-h-64 flex-col overflow-auto rounded-lg border border-border"
          aria-label="Сессии"
        >
          {live.map((s) => (
            <li key={s.id}>
              <label className="flex min-h-(--table-row-height) cursor-pointer items-center gap-2 px-(--pad-x) py-1 hover:bg-accent">
                <Checkbox checked={chosen.includes(s.id)} onCheckedChange={() => toggle(s.id)} />
                <span className="min-w-0 truncate">
                  {where[s.id]?.label ?? sessionTitle(s.id) ?? s.title}
                  {where[s.id] && (
                    <span className="block truncate text-caption text-muted-foreground">
                      {sessionTitle(s.id) ?? s.title}
                    </span>
                  )}
                </span>
                <span className="ml-auto shrink-0 text-caption text-muted-foreground">
                  {s.kind.type === 'ssh' ? 'SSH' : 'локальный'}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <DialogActions
        primary={{
          label: `Включить для ${chosen.length}`,
          disabled: chosen.length < 2,
          onClick: () => enable(chosen),
        }}
        cancel={() => setPicking(false)}
        extra={
          ids.length > 0 && (
            <Button
              onClick={() => {
                disable();
                setPicking(false);
              }}
            >
              Выключить broadcast
            </Button>
          )
        }
      />
    </div>
  );
}

/** Always-visible bar while broadcast is on. */
export function BroadcastBar() {
  const { ids, disable, setPicking } = useBroadcast();
  useSessions((s) => s.remoteTitles);
  if (ids.length === 0) return null;
  return (
    <div
      role="status"
      aria-label="Broadcast включён"
      className="flex h-(--h-toolbar) shrink-0 items-center gap-2 border-b border-warning/50 bg-warning/10 px-(--pad-x) text-caption"
    >
      <Radio aria-hidden className="size-(--icon) shrink-0 animate-pulse text-warning" />
      <span className="shrink-0 rounded-sm bg-warning px-2 py-0.5 text-caption font-semibold tracking-wide text-warning-foreground">
        BROADCAST
      </span>
      <span className="min-w-0 truncate text-muted-foreground">
        ввод уходит в {ids.length} сесс.:{' '}
        {ids.map((id) => sessionTitle(id) ?? id.slice(0, 6)).join(', ')}
      </span>
      <span className="ml-auto flex shrink-0 gap-1">
        <Button onClick={() => setPicking(true)}>Изменить</Button>
        <Button icon={<X className="size-(--icon)" />} onClick={disable}>
          Выключить
        </Button>
      </span>
    </div>
  );
}
