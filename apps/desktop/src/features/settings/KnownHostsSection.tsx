import { useEffect, useState } from 'react';
import { Download, FolderOpen, ShieldCheck, Trash2 } from 'lucide-react';
import type { KnownHost } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import type { CtxItem } from '../../app/contextMenu';
import { Button, IconButton } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openFile } from '../../ipc/dialog';
import { describeError } from '../../ipc/errors';
import { useProfiles } from '../../stores/profiles';
import { t } from '../../shared/i18n';
import { toast } from '../../stores/toasts';
import { EmptyState } from '../../shared/ui/empty-state';
import { Badge } from '../../shared/ui/badge';
import { plural } from '../metrics/format';
import { ErrorNote } from './controls';
import { problemDetail, reportProblem } from './saveStatus';
import { BlockTitle, GroupBlock, Section } from './SettingsView';

/**
 * Trusted host keys (ADR-0003): Settings → Безопасность. A new key is never
 * accepted on its own; a changed key blocks the connection until the old one
 * is removed here. Moved from Connections: it is a security setting, not a
 * place to connect from.
 */

const hostId = (k: KnownHost) => k.id;
/** `host`, or `host:port` off the default port. */
const hostName = (k: KnownHost) => `${k.host}${k.port !== 22 ? `:${k.port}` : ''}`;
const BY_HOST = { column: 'host', direction: 'asc' } as const;

/** Removes trusted keys after one native confirmation; the list reloads on the core's event. */
async function removeKeys(keys: KnownHost[]) {
  if (keys.length === 0) return;
  try {
    const yes = await confirmDestructive({
      title:
        keys.length === 1
          ? `Удалить ключ ${hostName(keys[0]!)}?`
          : `Удалить ключи (${keys.length})?`,
      message:
        keys.length === 1
          ? 'При следующем подключении отпечаток сервера придётся сверить заново.'
          : 'При следующем подключении к этим серверам отпечатки придётся сверить заново.',
      action: 'Удалить',
    });
    if (!yes) return;
    for (const k of keys) await api.knownHostDelete(k.id);
  } catch (e) {
    reportProblem(t('settings.knownHosts.deleteFailed'))(e);
  }
}

function copy(text: string) {
  navigator.clipboard
    .writeText(text)
    .then(() => toast.success('Скопировано'))
    .catch((e: unknown) => toast.error(describeError(e)));
}

/**
 * The table's columns. Algorithm and source start hidden (the header's menu
 * shows them), so host and fingerprint fit the Settings window.
 */
const COLUMNS: DataTableColumn<KnownHost>[] = [
  {
    id: 'host',
    header: 'Хост',
    width: 160,
    minWidth: 80,
    grow: true,
    selectable: true,
    className: 'font-mono text-xs',
    sortValue: hostName,
    cell: hostName,
  },
  {
    id: 'algorithm',
    header: 'Алгоритм',
    width: 130,
    optional: true,
    defaultHidden: true,
    className: 'text-xs text-muted-foreground',
    sortValue: (k) => k.algorithm,
    cell: (k) => k.algorithm,
  },
  {
    id: 'fingerprint',
    header: 'Отпечаток SHA256',
    width: 280,
    selectable: true,
    className: 'font-mono text-xs',
    sortValue: (k) => k.fingerprint,
    cellTitle: (k) => k.fingerprint,
    cell: (k) => k.fingerprint,
  },
  {
    id: 'source',
    header: 'Источник',
    width: 110,
    optional: true,
    defaultHidden: true,
    sortValue: (k) => k.source,
    cell: (k) => (
      <Badge variant={k.source === 'imported' ? 'secondary' : 'success'}>
        {k.source === 'imported' ? 'импорт' : 'подтверждён'}
      </Badge>
    ),
  },
  {
    id: 'actions',
    header: '',
    width: 40,
    align: 'end',
    resizable: false,
    cell: (k) => (
      <IconButton
        label={`Удалить ключ ${k.host}`}
        icon={<Trash2 size={16} />}
        // Delete and the row menu do the same; the grid stays one Tab stop.
        tabIndex={-1}
        className="hover:bg-destructive/10 hover:text-destructive"
        onClick={() => void removeKeys([k])}
      />
    ),
  },
];

function keysMenu(keys: KnownHost[]): CtxItem[] {
  const one = keys.length === 1 ? keys[0] : undefined;
  return [
    one && { label: 'Копировать отпечаток', action: () => copy(one.fingerprint) },
    one && { label: 'Копировать хост', action: () => copy(hostName(one)) },
    'separator',
    keys.length > 0 && {
      label: keys.length > 1 ? `Удалить ключи (${keys.length})` : 'Удалить ключ',
      action: () => removeKeys(keys),
    },
  ];
}

/** The key list and the known_hosts import. */
function useKnownHosts() {
  const { knownHosts, loadKnownHosts } = useProfiles();
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  // The last import's failure, said plainly; the core's text under «Подробности».
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    loadKnownHosts().catch(
      reportProblem(t('settings.knownHosts.loadFailed'), () => loadKnownHosts()),
    );
  }, [loadKnownHosts]);

  // Picking only fills the field: importing trusts keys, so it stays a separate click.
  async function browse() {
    setPicking(true);
    try {
      let defaultPath = path.trim();
      if (!defaultPath) {
        const home = await api.localHome().catch(() => null);
        if (home) defaultPath = `${home.replace(/[\\/]+$/, '')}/.ssh/known_hosts`;
      }
      const picked = await openFile({ title: 'Файл known_hosts для импорта', defaultPath });
      if (picked) setPath(picked);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setPicking(false);
    }
  }

  async function importFile() {
    setBusy(true);
    setImportError(null);
    try {
      const r = await api.knownHostsImport(path.trim() || null);
      const skipped = r.stats.skippedHashed + r.stats.skippedPatterns + r.stats.skippedMarkers;
      toast.success(
        `Импорт из ${r.path}: добавлено ${r.added}, уже было ${r.alreadyKnown}` +
          (skipped ? `, пропущено ${skipped} (хэшированные имена, шаблоны, @-метки)` : '') +
          (r.stats.invalid ? `, ошибок ${r.stats.invalid}` : ''),
      );
    } catch (e) {
      setImportError(problemDetail(e));
    } finally {
      setBusy(false);
    }
  }

  return { knownHosts, path, setPath, busy, picking, browse, importFile, importError };
}

const EMPTY_TEXT =
  'Ключ сервера попадает сюда, когда вы подтверждаете его отпечаток при первом подключении, или импортом из ~/.ssh/known_hosts.';

/** Settings → Безопасность: import on top, the keys below in a fixed-height table. */
export function KnownHostsSection() {
  const { knownHosts, path, setPath, busy, picking, browse, importFile, importError } =
    useKnownHosts();
  return (
    <Section
      title="Доверенные SSH-ключи"
      subtitle="Новый ключ не принимается сам; при смене ключа подключение блокируется, пока старый не удалён здесь"
      actions={
        knownHosts.length > 0 ? (
          <Badge variant="secondary">
            {knownHosts.length} {plural(knownHosts.length, 'ключ', 'ключа', 'ключей')}
          </Badge>
        ) : null
      }
    >
      <GroupBlock id="knownHostsImport" className="flex flex-col gap-3 py-4">
        <BlockTitle
          label="Импорт из known_hosts"
          hint="Ключи из файла OpenSSH становятся доверенными; хэшированные имена и шаблоны пропускаются"
        />
        <div className="flex flex-wrap items-center gap-2">
          <TextInput
            aria-label="Путь к known_hosts"
            className="min-w-40 flex-1 basis-48 font-mono"
            placeholder="~/.ssh/known_hosts (по умолчанию)"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
          <Button
            icon={<FolderOpen size={16} />}
            busy={picking}
            title="Выбрать файл known_hosts"
            onClick={() => void browse()}
          >
            Выбрать…
          </Button>
          <Button icon={<Download size={16} />} busy={busy} onClick={() => void importFile()}>
            Импортировать
          </Button>
        </div>
        {importError && (
          <div role="alert" className="text-caption">
            <ErrorNote
              tone="destructive"
              message="Не удалось импортировать ключи — проверьте путь к файлу и права на чтение"
              detail={importError}
            />
          </div>
        )}
      </GroupBlock>
      <div data-setting="knownHosts" className="transition-colors data-[found]:bg-primary/10">
        {knownHosts.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck size={20} />}
            title="Доверенных ключей пока нет"
            description={EMPTY_TEXT}
            className="m-3 p-6"
          />
        ) : (
          // As high as its rows (header + keys), up to 256 px: a few keys show
          // no second scroll bar inside the pane's own.
          <div
            className="flex max-h-64 min-h-0 flex-col overflow-hidden"
            style={{ height: `calc(var(--table-row-height) * ${knownHosts.length + 1} + 1px)` }}
          >
            <DataTable
              label="Доверенные ключи"
              tableId="settings-known-hosts"
              rows={knownHosts}
              columns={COLUMNS}
              getRowId={hostId}
              defaultSort={BY_HOST}
              typeahead={hostName}
              onDelete={(keys) => void removeKeys(keys)}
              contextMenu={keysMenu}
            />
          </div>
        )}
      </div>
    </Section>
  );
}
