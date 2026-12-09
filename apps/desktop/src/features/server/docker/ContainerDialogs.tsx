import { useMemo, useState } from 'react';
import { ArrowUp, Eye, EyeOff, File, Folder, FolderSymlink, RefreshCw } from 'lucide-react';
import type {
  DockerContainer,
  DockerEnvVar,
  DockerFsEntry,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog } from '../../../components/Dialog';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { t } from '../../../shared/i18n';
import { DASH, bytes } from '../../metrics/format';
import { dockerApi } from './api';
import { joinPath, parentPath } from './model';
import { copyText, describeServerError, TextDialog, useLoad } from './shared';

const MASK = '••••••';

/**
 * The container's environment (ТЗ §7 «с маскированием секретов»): values the
 * core marks secret (by name — PASSWORD, TOKEN, KEY… — or by a password in a
 * URL) are hidden until the user reveals them, one by one or all at once.
 */
export function EnvDialog({
  sessionId,
  sudo,
  c,
  onClose,
}: {
  sessionId: string;
  sudo: SudoChoice;
  c: DockerContainer;
  onClose: () => void;
}) {
  const r = useLoad(sessionId, `env:${c.id}`, () => dockerApi.env(sessionId, c.id, sudo));
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const vars = useMemo(() => r.data ?? [], [r.data]);
  const secrets = vars.filter((v) => v.secret).length;
  const allShown = secrets > 0 && vars.every((v) => !v.secret || shown.has(v.key));
  const toggle = (key: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const columns = useMemo<DataTableColumn<DockerEnvVar>[]>(
    () => [
      {
        id: 'key',
        header: t('docker.env.key'),
        width: 240,
        sortValue: (v) => v.key,
        selectable: true,
        className: 'font-mono text-mono',
        cell: (v) => v.key,
      },
      {
        id: 'value',
        header: t('docker.env.value'),
        width: 400,
        grow: true,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (v) => (
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate" title={v.secret && !shown.has(v.key) ? undefined : v.value}>
              {v.secret && !shown.has(v.key) ? MASK : v.value}
            </span>
            {v.secret && (
              <IconButton
                label={shown.has(v.key) ? t('docker.env.hide') : t('docker.env.show')}
                icon={shown.has(v.key) ? <EyeOff size={14} /> : <Eye size={14} />}
                onClick={() => toggle(v.key)}
              />
            )}
          </span>
        ),
      },
    ],
    [shown],
  );
  return (
    <Dialog
      open
      width={820}
      title={`${t('docker.c.env')}: ${c.name}`}
      description={t('docker.env.hint', { n: secrets })}
      onClose={onClose}
    >
      {/* The bar and the box keep their place whatever the answer (no jump). */}
      <div className="flex flex-col gap-2">
        <div className="flex shrink-0 items-center justify-end gap-1">
          <IconButton
            label={allShown ? t('docker.env.hideAll') : t('docker.env.showAll')}
            icon={allShown ? <EyeOff size={16} /> : <Eye size={16} />}
            disabled={secrets === 0}
            onClick={() =>
              setShown(
                allShown ? new Set() : new Set(vars.filter((v) => v.secret).map((v) => v.key)),
              )
            }
          />
        </div>
        <div className="flex h-[55vh] min-h-0 flex-col">
          {r.error ? (
            <ErrorState
              message={describeServerError(r.error)}
              onRetry={r.reload}
              retryLabel={t('caps.retry')}
            />
          ) : (
            <DataTable<DockerEnvVar>
              className="min-h-0 flex-1"
              label={t('docker.c.env')}
              tableId="docker.env"
              rows={vars}
              columns={columns}
              getRowId={(v) => v.key}
              contextMenu={(rows) =>
                rows.length === 1
                  ? [
                      { label: t('docker.env.copyKey'), action: () => void copyText(rows[0]!.key) },
                      {
                        label: t('docker.env.copyValue'),
                        action: () => void copyText(rows[0]!.value),
                      },
                    ]
                  : []
              }
              loading={r.loading}
              empty={<EmptyState fill title={t('docker.env.none')} />}
            />
          )}
        </div>
      </div>
    </Dialog>
  );
}

export type FsSource =
  | { kind: 'container'; name: string; title: string }
  | { kind: 'volume'; name: string; title: string };

function entryIcon(e: DockerFsEntry) {
  if (e.kind === 'd') return <Folder size={16} className="shrink-0 text-primary" aria-hidden />;
  if (e.kind === 'l') return <FolderSymlink size={16} className="shrink-0" aria-hidden />;
  return <File size={16} className="shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * Read-only browser of a container's file system (`docker exec … ls`) or a
 * volume's content (a throwaway container that mounts it read-only). A text
 * file of a container opens in a viewer (at most 1 MiB).
 */
export function FilesDialog({
  sessionId,
  sudo,
  source,
  onClose,
}: {
  sessionId: string;
  sudo: SudoChoice;
  source: FsSource;
  onClose: () => void;
}) {
  const [path, setPath] = useState('/');
  const [viewing, setViewing] = useState<string | null>(null);
  const r = useLoad(sessionId, `${source.kind}:${source.name}:${path}`, () =>
    source.kind === 'container'
      ? dockerApi.ls(sessionId, source.name, path, sudo)
      : dockerApi.volumeLs(sessionId, source.name, path, sudo),
  );
  const columns = useMemo<DataTableColumn<DockerFsEntry>[]>(
    () => [
      {
        id: 'name',
        header: t('docker.fs.name'),
        width: 260,
        grow: true,
        sortValue: (e) => e.name,
        cellTitle: (e) => (e.linkTarget ? `${e.name} → ${e.linkTarget}` : e.name),
        cell: (e) => (
          <span className="flex min-w-0 items-center gap-2">
            {entryIcon(e)}
            <span className="truncate">{e.name}</span>
            {e.linkTarget && (
              <span className="truncate text-muted-foreground">→ {e.linkTarget}</span>
            )}
          </span>
        ),
      },
      {
        id: 'size',
        header: t('docker.fs.size'),
        width: 90,
        align: 'end',
        sortValue: (e) => e.size ?? -1,
        cell: (e) => (e.kind === 'd' ? DASH : bytes(e.size)),
      },
      {
        id: 'mode',
        header: t('docker.fs.mode'),
        width: 110,
        className: 'font-mono text-mono',
        cell: (e) => e.mode,
      },
      {
        id: 'owner',
        header: t('docker.fs.owner'),
        width: 120,
        optional: true,
        cell: (e) => `${e.owner}:${e.group}`,
      },
      {
        id: 'modified',
        header: t('docker.fs.modified'),
        width: 150,
        optional: true,
        cell: (e) => e.modified,
      },
    ],
    [],
  );
  const open = (e: DockerFsEntry) => {
    const p = joinPath(path, e.name);
    if (e.kind === 'd' || e.kind === 'l') setPath(p);
    else if (source.kind === 'container') setViewing(p);
  };
  return (
    <Dialog
      open
      width={860}
      title={`${source.kind === 'container' ? t('docker.c.files') : t('docker.v.browse')}: ${source.title}`}
      description={source.kind === 'volume' ? t('docker.v.browseHint') : t('docker.fs.hint')}
      onClose={onClose}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1">
          <IconButton
            label={t('docker.fs.up')}
            icon={<ArrowUp size={16} />}
            disabled={path === '/'}
            onClick={() => setPath(parentPath(path))}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw size={16} className={r.loading ? 'animate-spin' : undefined} />}
            onClick={r.reload}
          />
          <code
            className="flex h-(--h-control) min-w-0 flex-1 items-center truncate rounded-md bg-muted px-2 font-mono text-mono"
            title={path}
          >
            {path}
          </code>
          <IconButton
            label={t('docker.fs.copyPath')}
            icon={<File size={16} />}
            onClick={() => void copyText(path)}
          />
        </div>
        <div className="flex h-[55vh] min-h-0 flex-col">
          {r.error ? (
            <ErrorState
              message={describeServerError(r.error)}
              onRetry={r.reload}
              retryLabel={t('caps.retry')}
            />
          ) : (
            <DataTable<DockerFsEntry>
              className="min-h-0 flex-1"
              label={t('docker.c.files')}
              tableId="docker.fs"
              rows={r.data ?? []}
              columns={columns}
              getRowId={(e) => e.name}
              sortGroup={(e) => (e.kind === 'd' ? 0 : 1)}
              defaultSort={{ column: 'name', direction: 'asc' }}
              onActivate={(rows) => rows[0] && open(rows[0])}
              typeahead={(e) => e.name}
              loading={r.loading}
              empty={<EmptyState fill title={t('docker.fs.empty')} />}
            />
          )}
        </div>
      </div>
      {viewing && source.kind === 'container' && (
        <FileViewer
          sessionId={sessionId}
          sudo={sudo}
          container={source.name}
          path={viewing}
          onClose={() => setViewing(null)}
        />
      )}
    </Dialog>
  );
}

function FileViewer({
  sessionId,
  sudo,
  container,
  path,
  onClose,
}: {
  sessionId: string;
  sudo: SudoChoice;
  container: string;
  path: string;
  onClose: () => void;
}) {
  const r = useLoad(sessionId, `cat:${container}:${path}`, () =>
    dockerApi.cat(sessionId, container, path, sudo),
  );
  const text = r.data
    ? r.data.binary
      ? t('docker.fs.binary')
      : r.data.text + (r.data.truncated ? `\n\n${t('docker.fs.truncated')}` : '')
    : undefined;
  return (
    <TextDialog
      title={path}
      text={text}
      loading={r.loading}
      error={r.error}
      onRetry={r.reload}
      onClose={onClose}
    />
  );
}
