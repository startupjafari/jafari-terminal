import { useMemo, useState } from 'react';
import { Archive, FileSearch, FolderOpen, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { DockerVolume, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { Input } from '../../../shared/ui/input';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { FilesDialog } from './ContainerDialogs';
import { InspectDialog } from './ContainersTab';
import { validName } from './model';
import { copyText, LoadError, PromptDialog, runAction, useLoad, type Loaded } from './shared';

type Dialog =
  | { kind: 'create' }
  | { kind: 'backup'; v: DockerVolume }
  | { kind: 'browse'; v: DockerVolume }
  | { kind: 'inspect'; v: DockerVolume }
  | null;

const validDir = (d: string) => d.startsWith('/') && !/[,:\n]/.test(d) && !d.includes('/../');

/**
 * Volumes (ТЗ §7): list with size (from `docker system df -v`, loaded on
 * demand: it can take a while), mount point and the containers using each;
 * create, remove, browse the content read-only, back up to a tar.gz on the
 * server.
 */
export function VolumesTab({
  sessionId,
  sudo,
  list,
}: {
  sessionId: string;
  sudo: SudoChoice;
  list: Loaded<DockerVolume[]>;
}) {
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [sizesWanted, setSizesWanted] = useState(0);
  const sizes = useLoad(sessionId, `df:${sizesWanted}:${sudo.mode}`, () =>
    sizesWanted ? dockerApi.diskUsage(sessionId, sudo) : Promise.resolve(null),
  );
  const volumes = useMemo(() => list.data ?? [], [list.data]);
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return volumes.filter(
      (v) =>
        !q ||
        v.name.toLowerCase().includes(q) ||
        (v.composeProject ?? '').toLowerCase().includes(q) ||
        v.containers.some((c) => c.toLowerCase().includes(q)),
    );
  }, [volumes, filter]);
  const chosen = rows.filter((r) => selected.includes(r.name));
  const volSizes = sizes.data?.volumeSizes;

  const remove = async (targets: DockerVolume[], force: boolean) => {
    if (!targets.length) return;
    setBusy(true);
    try {
      await runAction(
        (confirmed) =>
          dockerApi.volumeAction(
            sessionId,
            { type: 'remove', names: targets.map((v) => v.name), force },
            sudo,
            confirmed,
          ),
        t('docker.v.removed'),
      );
      list.reload();
    } finally {
      setBusy(false);
    }
  };

  const menu = (targets: DockerVolume[]): CtxItem[] => {
    if (!targets.length) return [];
    const one = targets.length === 1 ? targets[0]! : null;
    return [
      one && { label: t('docker.v.browse'), action: () => setDialog({ kind: 'browse', v: one }) },
      one && { label: t('docker.v.backup'), action: () => setDialog({ kind: 'backup', v: one }) },
      one && { label: t('docker.inspect'), action: () => setDialog({ kind: 'inspect', v: one }) },
      one && { label: t('docker.v.copyMount'), action: () => void copyText(one.mountpoint) },
      'separator',
      { label: t('docker.v.remove'), action: () => void remove(targets, false) },
      { label: t('docker.v.removeForce'), action: () => void remove(targets, true) },
    ];
  };

  const columns = useMemo<DataTableColumn<DockerVolume>[]>(
    () => [
      {
        id: 'name',
        header: t('docker.v.name'),
        width: 260,
        grow: true,
        sortValue: (v) => v.name,
        cellTitle: (v) => v.name,
        cell: (v) => (
          <span className="truncate">
            {v.name}
            {v.anonymous && (
              <span className="ml-2 text-caption text-muted-foreground">
                {t('docker.v.anonymous')}
              </span>
            )}
          </span>
        ),
      },
      {
        id: 'size',
        header: t('docker.v.size'),
        width: 100,
        align: 'end',
        cell: (v) => volSizes?.[v.name] ?? DASH,
      },
      {
        id: 'driver',
        header: t('docker.v.driver'),
        width: 90,
        optional: true,
        sortValue: (v) => v.driver,
        cell: (v) => v.driver,
      },
      {
        id: 'mount',
        header: t('docker.v.mountpoint'),
        width: 280,
        optional: true,
        selectable: true,
        cellTitle: (v) => v.mountpoint,
        cell: (v) => <span className="truncate font-mono text-xs">{v.mountpoint}</span>,
      },
      {
        id: 'containers',
        header: t('docker.v.containers'),
        width: 200,
        sortValue: (v) => v.containers.length,
        cellTitle: (v) => v.containers.join(', '),
        cell: (v) =>
          v.containers.length ? (
            <span className="truncate">{v.containers.join(', ')}</span>
          ) : (
            <span className="text-muted-foreground">{t('docker.v.unused')}</span>
          ),
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 130,
        optional: true,
        sortValue: (v) => v.composeProject ?? '',
        cell: (v) => v.composeProject ?? DASH,
      },
    ],
    [volSizes],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  const one = chosen.length === 1 ? chosen[0]! : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <Input
          size="sm"
          className="w-56"
          type="search"
          aria-label={t('docker.filter')}
          placeholder={t('docker.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button size="sm" icon={<Plus size={16} />} onClick={() => setDialog({ kind: 'create' })}>
          {t('docker.v.create')}
        </Button>
        <IconButton
          label={t('docker.v.browse')}
          icon={<FolderOpen size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'browse', v: one })}
        />
        <IconButton
          label={t('docker.v.backup')}
          icon={<Archive size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'backup', v: one })}
        />
        <IconButton
          label={t('docker.inspect')}
          icon={<FileSearch size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'inspect', v: one })}
        />
        <IconButton
          label={t('docker.v.remove')}
          icon={<Trash2 size={16} />}
          disabled={busy || !chosen.length}
          onClick={() => void remove(chosen, false)}
        />
        <div className="ml-auto flex items-center gap-2">
          {sizes.error ? (
            <span className="text-caption text-destructive">{t('docker.v.sizesFailed')}</span>
          ) : null}
          <Button
            size="sm"
            busy={!!sizesWanted && sizes.loading}
            onClick={() => setSizesWanted((n) => n + 1)}
          >
            {sizes.data ? t('docker.v.sizesAgain') : t('docker.v.sizes')}
          </Button>
          <Button
            size="sm"
            icon={<RefreshCw size={16} className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          >
            {t('caps.refresh')}
          </Button>
        </div>
      </div>
      <DataTable<DockerVolume>
        className="min-h-0 flex-1"
        label={t('docker.tab.volumes')}
        tableId="docker.volumes"
        rows={rows}
        columns={columns}
        getRowId={(v) => v.name}
        selected={selected}
        onSelectionChange={(s) => setSelected(s)}
        onActivate={(r) => r[0] && setDialog({ kind: 'browse', v: r[0] })}
        contextMenu={menu}
        typeahead={(v) => v.name}
        defaultSort={{ column: 'name', direction: 'asc' }}
        empty={
          <p className="p-4 text-sm text-muted-foreground">
            {list.loading ? t('live.loading') : t('docker.v.none')}
          </p>
        }
      />
      {dialog?.kind === 'create' && (
        <PromptDialog
          title={t('docker.v.create')}
          submit={t('docker.v.createRun')}
          fields={[
            { id: 'name', label: t('docker.v.name'), check: validName },
            {
              id: 'driver',
              label: t('docker.v.driver'),
              placeholder: 'local',
              optional: true,
              check: validName,
            },
          ]}
          onSubmit={async (v) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.volumeAction(
                  sessionId,
                  { type: 'create', name: v.name!, driver: v.driver || null },
                  sudo,
                  confirmed,
                ),
              t('docker.v.created'),
            );
            list.reload();
            return ok;
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'backup' && (
        <PromptDialog
          title={`${t('docker.v.backup')}: ${dialog.v.name}`}
          description={t('docker.v.backupHint')}
          submit={t('docker.v.backupRun')}
          fields={[
            {
              id: 'dir',
              label: t('docker.v.backupDir'),
              initial: '/var/backups',
              check: validDir,
            },
          ]}
          onSubmit={async (v) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.volumeAction(
                  sessionId,
                  { type: 'backup', name: dialog.v.name, dir: v.dir!, image: null },
                  sudo,
                  confirmed,
                ),
              t('docker.v.backedUp', { dir: v.dir! }),
            );
            return ok;
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'browse' && (
        <FilesDialog
          sessionId={sessionId}
          sudo={sudo}
          source={{ kind: 'volume', name: dialog.v.name, title: dialog.v.name }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'inspect' && (
        <InspectDialog
          sessionId={sessionId}
          sudo={sudo}
          kind="volume"
          name={dialog.v.name}
          title={dialog.v.name}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
