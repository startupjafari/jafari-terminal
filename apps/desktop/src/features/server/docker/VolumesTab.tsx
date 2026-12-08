import { useMemo, useState } from 'react';
import {
  Archive,
  Copy,
  FileSearch,
  FolderOpen,
  HardDrive,
  PanelRight,
  Plus,
  RefreshCw,
  Ruler,
  Trash2,
} from 'lucide-react';
import type { DockerVolume, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { FilesDialog } from './ContainerDialogs';
import { InspectDialog } from './ContainersTab';
import { validName } from './model';
import {
  copyText,
  describeServerError,
  DetailsHeading,
  DetailsPanel,
  Fact,
  Facts,
  LoadError,
  nameList,
  PromptDialog,
  runAction,
  useLoad,
  useViewFlag,
  type Loaded,
} from './shared';

type Dialog =
  | { kind: 'create' }
  | { kind: 'backup'; v: DockerVolume }
  | { kind: 'browse'; v: DockerVolume }
  | { kind: 'inspect'; v: DockerVolume }
  | null;

const validDir = (d: string) => d.startsWith('/') && !/[,:\n]/.test(d) && !d.includes('/../');

/**
 * Volumes (ТЗ §17): name, driver, mount point, the containers using each,
 * the Compose project; a size only when Docker reported it — `docker system
 * df -v` runs on an explicit click, never by itself (it walks every volume).
 * Create, remove (data loss said plainly), browse read-only, back up.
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
  const [details, setDetails] = useViewFlag('volumes.details', true);
  const [sizesWanted, setSizesWanted] = useState(0);
  const sizes = useLoad(sessionId, `df:${sizesWanted}:${sudo.mode}`, () =>
    sizesWanted ? dockerApi.diskUsage(sessionId, sudo) : Promise.resolve(null),
  );
  const rows = useMemo(() => list.data ?? [], [list.data]);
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
        volumeRemoveNotes(targets),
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
      one && { label: t('ui3.docker.v.copyName'), action: () => void copyText(one.name) },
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
        width: 200,
        grow: 1,
        maxWidth: 360,
        pinned: true,
        sortValue: (v) => v.name,
        cell: (v) => (
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{v.name}</span>
            {v.anonymous && (
              <Badge variant="secondary" className="shrink-0">
                {t('docker.v.anonymous')}
              </Badge>
            )}
          </span>
        ),
      },
      {
        id: 'size',
        header: t('docker.v.size'),
        width: 90,
        align: 'end',
        // Only what Docker reported; unknown stays «—» with the reason.
        cellTitle: (v) => (volSizes?.[v.name] ? undefined : t('ui3.docker.v.sizeUnknown')),
        cell: (v) => volSizes?.[v.name] ?? DASH,
      },
      {
        id: 'driver',
        header: t('docker.v.driver'),
        width: 80,
        optional: true,
        sortValue: (v) => v.driver,
        cell: (v) => v.driver || DASH,
      },
      {
        id: 'mount',
        header: t('docker.v.mountpoint'),
        width: 220,
        grow: 0.5,
        maxWidth: 420,
        optional: true,
        selectable: true,
        className: 'font-mono text-mono',
        sortValue: (v) => v.mountpoint,
        cell: (v) => <span className="truncate">{v.mountpoint || DASH}</span>,
      },
      {
        id: 'containers',
        header: t('docker.v.containers'),
        width: 160,
        grow: 0.3,
        maxWidth: 300,
        sortValue: (v) => v.containers.length,
        filterValue: (v) => v.containers.join(' '),
        cell: (v) =>
          v.containers.length ? <span className="truncate">{v.containers.join(', ')}</span> : DASH,
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 130,
        optional: true,
        sortValue: (v) => v.composeProject ?? '',
        cell: (v) => v.composeProject ?? DASH,
      },
      {
        id: 'state',
        header: t('ui3.docker.i.state'),
        width: 140,
        optional: true,
        sortValue: (v) => (v.containers.length ? 0 : 1),
        filterValue: (v) =>
          v.containers.length ? t('ui3.docker.v.attached') : t('ui3.docker.v.detached'),
        cellTitle: (v) => (v.containers.length ? undefined : t('ui3.docker.v.detachedHint')),
        cell: (v) =>
          v.containers.length ? (
            <StatusIndicator status="ok" label={t('ui3.docker.v.attached')} />
          ) : (
            <StatusIndicator status="stopped" label={t('ui3.docker.v.detached')} />
          ),
      },
      {
        id: 'scope',
        header: 'Scope',
        width: 80,
        optional: true,
        defaultHidden: true,
        cell: (v) => v.scope || DASH,
      },
    ],
    [volSizes],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  const one = chosen.length === 1 ? chosen[0]! : null;
  const actions: ToolbarAction[] = [
    {
      id: 'create',
      label: t('docker.v.create'),
      icon: <Plus />,
      pinned: true,
      onSelect: () => setDialog({ kind: 'create' }),
    },
    {
      id: 'browse',
      label: t('docker.v.browse'),
      icon: <FolderOpen />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'browse', v: one }),
    },
    {
      id: 'backup',
      label: t('docker.v.backup'),
      icon: <Archive />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'backup', v: one }),
    },
    {
      id: 'inspect',
      label: t('docker.inspect'),
      icon: <FileSearch />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'inspect', v: one }),
    },
    {
      id: 'copy',
      label: t('docker.v.copyMount'),
      icon: <Copy />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && void copyText(one.mountpoint),
    },
    {
      id: 'remove',
      label: t('docker.v.remove'),
      icon: <Trash2 />,
      iconOnly: true,
      variant: 'danger',
      separatorBefore: true,
      disabled: busy || !chosen.length,
      onSelect: () => void remove(chosen, false),
    },
    {
      id: 'sizes',
      label: sizes.data ? t('docker.v.sizesAgain') : t('docker.v.sizes'),
      icon: <Ruler />,
      separatorBefore: true,
      busy: !!sizesWanted && sizes.loading,
      onSelect: () => setSizesWanted((n) => n + 1),
    },
  ];

  const table = (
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
      onDelete={(r) => void remove(r, false)}
      contextMenu={menu}
      typeahead={(v) => v.name}
      defaultSort={{ column: 'name', direction: 'asc' }}
      filterText={filter}
      loading={list.loading}
      error={list.error ? describeServerError(list.error) : null}
      onRetry={list.reload}
      empty={
        <EmptyState
          icon={<HardDrive />}
          title={filter ? t('ui3.docker.noMatch') : t('docker.v.none')}
        />
      }
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('ui3.docker.v.toolbar')}>
        <SearchInput
          size="sm"
          className="w-56 shrink-0"
          aria-label={t('docker.filter')}
          placeholder={t('ui3.docker.v.filter')}
          value={filter}
          onValueChange={setFilter}
        />
        <ToolbarActions actions={actions} />
        <ToolbarGroup className="flex shrink-0 items-center gap-1">
          {sizes.error ? (
            <span
              role="status"
              className="max-w-48 truncate text-caption text-destructive"
              title={describeServerError(sizes.error)}
            >
              {t('docker.v.sizesFailed')}
            </span>
          ) : null}
          <IconButton
            label={t('ui3.docker.detailsPanel')}
            icon={<PanelRight />}
            pressed={details}
            onClick={() => setDetails(!details)}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          />
        </ToolbarGroup>
      </Toolbar>
      {!sizes.data && (
        <p className="shrink-0 truncate border-b border-border px-(--pad-x) py-1 text-caption text-muted-foreground">
          {t('ui3.docker.v.sizesNote')}
        </p>
      )}
      {details ? (
        <SplitPane
          direction="horizontal"
          id="docker.volumes.details"
          primary="second"
          defaultSize={320}
          minSize={240}
          minOtherSize={360}
          label={t('ui3.docker.detailsPanel')}
          className="min-h-0 flex-1"
          firstClassName="flex flex-col"
          secondClassName="flex flex-col"
        >
          {table}
          {one ? (
            <VolumeDetails
              v={one}
              size={volSizes?.[one.name] ?? null}
              onBrowse={() => setDialog({ kind: 'browse', v: one })}
              onBackup={() => setDialog({ kind: 'backup', v: one })}
              onInspect={() => setDialog({ kind: 'inspect', v: one })}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col border-l border-border bg-card">
              <EmptyState
                icon={<PanelRight />}
                title={
                  chosen.length > 1
                    ? t('ui3.docker.v.many', { n: chosen.length })
                    : t('ui3.docker.v.pick')
                }
              />
            </div>
          )}
        </SplitPane>
      ) : (
        table
      )}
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

/** Removing volumes: the data goes for good; a volume in use is refused (ТЗ §17). */
export function volumeRemoveNotes(targets: readonly DockerVolume[]): string[] {
  const notes = [t('ui3.docker.v.note.remove', { names: nameList(targets.map((v) => v.name)) })];
  for (const v of targets) {
    if (v.containers.length) {
      notes.push(
        t('ui3.docker.v.note.inUse', { name: v.name, containers: nameList(v.containers) }),
      );
    }
  }
  if (targets.some((v) => !v.containers.length)) notes.push(t('ui3.docker.v.detachedHint'));
  return notes;
}

function VolumeDetails({
  v,
  size,
  onBrowse,
  onBackup,
  onInspect,
}: {
  v: DockerVolume;
  size: string | null;
  onBrowse: () => void;
  onBackup: () => void;
  onInspect: () => void;
}) {
  return (
    <DetailsPanel
      title={v.name}
      actions={
        <>
          <IconButton label={t('docker.v.browse')} icon={<FolderOpen />} onClick={onBrowse} />
          <IconButton label={t('docker.v.backup')} icon={<Archive />} onClick={onBackup} />
          <IconButton label={t('docker.inspect')} icon={<FileSearch />} onClick={onInspect} />
        </>
      }
      status={
        v.containers.length ? (
          <StatusIndicator status="ok" label={t('ui3.docker.v.attached')} />
        ) : (
          <div className="flex flex-col gap-1">
            <StatusIndicator status="stopped" label={t('ui3.docker.v.detached')} />
            <p className="text-caption text-muted-foreground">{t('ui3.docker.v.detachedHint')}</p>
          </div>
        )
      }
    >
      <Facts>
        <Fact label={t('docker.v.size')}>{size ?? t('ui3.docker.v.sizeUnknownShort')}</Fact>
        <Fact label={t('docker.v.driver')}>{v.driver}</Fact>
        <Fact label="Scope">{v.scope}</Fact>
        <Fact label={t('docker.v.mountpoint')} mono>
          {v.mountpoint}
        </Fact>
        <Fact label={t('docker.c.compose')}>{v.composeProject}</Fact>
        <Fact label={t('ui3.docker.v.kind')}>
          {v.anonymous ? t('docker.v.anonymous') : t('ui3.docker.v.named')}
        </Fact>
      </Facts>
      <section className="flex flex-col gap-1">
        <DetailsHeading>
          {t('docker.v.containers')} · {v.containers.length}
        </DetailsHeading>
        {v.containers.length ? (
          <ul className="flex flex-col gap-0.5 text-body">
            {v.containers.map((c) => (
              <li key={c} className="truncate" title={c}>
                {c}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-caption text-subtle-foreground">{DASH}</p>
        )}
      </section>
    </DetailsPanel>
  );
}
