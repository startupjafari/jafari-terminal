import { useId, useState } from 'react';
import { FileInput, Plus } from 'lucide-react';

import { cn } from '../../shared/lib/utils';
import { Button } from '../../shared/ui/button';
import { Input } from '../../shared/ui/input';
import { Panel } from '../../shared/ui/panel';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../shared/ui/tooltip';
import { useProfiles } from '../../stores/profiles';
import { connectServer } from '../connections/commands';
import { editProfile } from '../connections/editors';
import { address, findProfile, importSshConfig, parseQuickTarget } from './hosts';

/**
 * `user@host:port` → a saved server with that address connects in a new
 * tab; an address not saved yet opens the «Новый сервер» form (sessions run
 * from saved servers only).
 */
export function QuickConnect() {
  const profiles = useProfiles((s) => s.profiles);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const hintId = useId();

  // What Enter will do, said under the field while typing.
  const parsed = text.trim() ? parseQuickTarget(text) : null;
  const match = parsed?.ok ? findProfile(profiles, parsed.target) : null;
  const hint = error
    ? error
    : match
      ? `Сервер «${match.name}» — ${match.username}@${address(match.host, match.port)}`
      : parsed?.ok
        ? 'Такого сервера нет в списке — откроется форма нового сервера'
        : 'Адрес сохранённого сервера или его имя';

  function submit() {
    const result = parseQuickTarget(text);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const profile = findProfile(useProfiles.getState().profiles, result.target);
    if (profile) {
      setText('');
      void connectServer(profile.id);
      return;
    }
    // Not saved yet: the new-server form, filled with what was typed.
    const { user, host, port } = result.target;
    editProfile('new', null, {
      name: host,
      host,
      port: port ?? 22,
      ...(user ? { username: user } : {}),
    });
  }

  return (
    // A form on its own panel (ADR-0035 §8): «Подключить» is the page's one primary action.
    <Panel padded className="col-span-12">
      <form
        noValidate
        aria-label="Быстрое подключение"
        className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Input
          size="md"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          placeholder="user@host:port"
          aria-label="Адрес сервера: user@host:port"
          aria-invalid={error ? true : undefined}
          aria-describedby={hintId}
          autoComplete="off"
          spellCheck={false}
          className="px-3 font-mono"
        />
        <div className="flex items-center gap-2">
          <Button type="submit" size="md" className="gap-2">
            Подключить
          </Button>
          <Button
            type="button"
            size="md"
            variant="outline"
            className="gap-2"
            onClick={() => editProfile('new')}
          >
            <Plus size={16} aria-hidden />
            Сервер
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="md"
                variant="ghost"
                icon
                loading={importing}
                aria-label="Импорт из ~/.ssh/config"
                className="text-muted-foreground"
                onClick={async () => {
                  setImporting(true);
                  await importSshConfig();
                  setImporting(false);
                }}
              >
                <FileInput size={16} aria-hidden />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Импорт из ~/.ssh/config</TooltipContent>
          </Tooltip>
        </div>
        {/* One line kept for the hint, so nothing moves when it changes. */}
        <p
          id={hintId}
          role={error ? 'alert' : undefined}
          className={cn(
            'col-span-2 min-h-4 truncate text-xs',
            error ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {hint}
        </p>
      </form>
    </Panel>
  );
}
