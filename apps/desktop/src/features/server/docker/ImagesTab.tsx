import { useCallback, useMemo, useState } from 'react';
import {
  Copy,
  Download,
  FileSearch,
  Filter,
  Layers,
  ListTree,
  RefreshCw,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DockerContainer, DockerImage, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn, type RowGroup } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { InspectDialog } from './ContainersTab';
import {
  imageRef,
  imageRepoGroup,
  imageUsers,
  shortId,
  unusedImages,
  validImageRef,
} from './model';
import {
  copyText,
  describeServerError,
  DetailsHeading,
  DetailsPanel,
  DetailsSplit,
  Fact,
  Facts,
  ListEmpty,
  nameList,
  PromptDialog,
  runAction,
  TabLoadError,
  useViewFlag,
  type Loaded,
} from './shared';

type Dialog =
  | { kind: 'pull' }
  | { kind: 'push'; image: DockerImage }
  | { kind: 'tag'; image: DockerImage }
  | { kind: 'inspect'; image: DockerImage }
  | null;

type Row = DockerImage & { users: string[] };

const key = (i: DockerImage) => `${i.id}|${i.repository}|${i.tag}`;

/** Tags of one repository under one header; untagged images together. */
const byRepository = (i: Row): RowGroup<string> => {
  const g = imageRepoGroup(i);
  return { id: g, label: g === '<none>' ? t('ui3.docker.i.untagged') : g };
};

/**
 * Images (ТЗ §16): repository, tag, id, size, created, the containers made
 * from each; pull, push, tag, inspect, remove (with the containers that use
 * it named in the confirmation), only-unused filter, grouping by repository.
 */
export function ImagesTab({
  sessionId,
  sudo,
  list,
  containers,
}: {
  sessionId: string;
  sudo: SudoChoice;
  list: Loaded<DockerImage[]>;
  /** All containers (for «used by»), from the section. */
  containers: readonly DockerContainer[];
}) {
  const [filter, setFilter] = useState('');
  const [onlyUnused, setOnlyUnused] = useState(false);
  const [grouped, setGrouped] = useViewFlag('images.group', false);
  const [selected, setSelected] = useState<string[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const images = useMemo(() => list.data ?? [], [list.data]);
  const unused = useMemo(() => unusedImages(images), [images]);
  const rows = useMemo<Row[]>(
    () => (onlyUnused ? unused : images).map((i) => ({ ...i, users: imageUsers(i, containers) })),
    [images, unused, onlyUnused, containers],
  );
  const chosen = rows.filter((r) => selected.includes(key(r)));

  const remove = async (targets: Row[], force: boolean) => {
    if (!targets.length) return;
    setBusy(true);
    try {
      // A tagged image is removed by its reference (only that tag goes);
      // an untagged one by its id.
      const ids = [
        ...new Set(targets.map((i) => (i.repository === '<none>' ? i.id : imageRef(i)))),
      ];
      await runAction(
        (confirmed) =>
          dockerApi.imageAction(sessionId, { type: 'remove', ids, force }, sudo, confirmed),
        t('docker.i.removed'),
        removeNotes(targets, force),
      );
      list.reload();
    } finally {
      setBusy(false);
    }
  };

  const pull = useCallback(
    async (reference: string) => {
      const ok = await runAction(
        (confirmed) =>
          dockerApi.imageAction(sessionId, { type: 'pull', reference }, sudo, confirmed),
        t('docker.i.pulled', { ref: reference }),
      );
      list.reload();
      return ok;
    },
    [sessionId, sudo, list],
  );

  const menu = (targets: Row[]): CtxItem[] => {
    if (!targets.length) return [];
    const one = targets.length === 1 ? targets[0]! : null;
    const tagged = one && one.repository !== '<none>';
    return [
      one && {
        label: t('docker.inspect'),
        action: () => setDialog({ kind: 'inspect', image: one }),
      },
      one && { label: t('docker.i.tag'), action: () => setDialog({ kind: 'tag', image: one }) },
      tagged && {
        label: t('docker.i.push'),
        action: () => setDialog({ kind: 'push', image: one }),
      },
      tagged && {
        label: t('docker.i.pullAgain'),
        action: () => void pull(imageRef(one)),
      },
      one && { label: t('docker.c.copyId'), action: () => void copyText(one.id) },
      tagged && { label: t('ui3.docker.i.copyRef'), action: () => void copyText(imageRef(one)) },
      'separator',
      { label: t('docker.i.remove'), action: () => void remove(targets, false) },
      { label: t('docker.i.removeForce'), action: () => void remove(targets, true) },
    ];
  };

  const columns = useMemo<DataTableColumn<Row>[]>(
    () => [
      {
        id: 'repo',
        header: t('docker.i.repository'),
        width: 200,
        grow: 1,
        // The repository used to eat the table (ТЗ §16): capped.
        maxWidth: 360,
        pinned: true,
        sortValue: (i) => i.repository,
        cell: (i) => (
          <span className={cn('truncate', i.dangling && 'text-muted-foreground')}>
            {i.repository}
          </span>
        ),
      },
      {
        id: 'tag',
        header: t('docker.i.tagCol'),
        width: 120,
        grow: 0.3,
        maxWidth: 240,
        sortValue: (i) => i.tag,
        cell: (i) => (
          <span className={cn('truncate', i.tag === '<none>' && 'text-muted-foreground')}>
            {i.tag}
          </span>
        ),
      },
      {
        id: 'id',
        header: t('ui3.docker.i.id'),
        width: 120,
        className: 'font-mono text-mono',
        selectable: true,
        sortValue: (i) => i.id,
        // The full id in the tooltip (and «Копировать ID» in the menu).
        cellTitle: (i) => i.id,
        cell: (i) => shortId(i.id),
      },
      {
        id: 'size',
        header: t('docker.i.size'),
        width: 90,
        align: 'end',
        descFirst: true,
        sortValue: (i) => i.sizeBytes ?? -1,
        cell: (i) => i.size || DASH,
      },
      {
        id: 'created',
        header: t('docker.i.created'),
        width: 140,
        descFirst: true,
        optional: true,
        sortValue: (i) => i.createdAt,
        cellTitle: (i) => i.createdAt,
        cell: (i) => i.createdSince || i.createdAt || DASH,
      },
      {
        id: 'used',
        header: t('docker.i.containers'),
        width: 96,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (i) => i.containers,
        filterValue: (i) => i.users.join(' '),
        cellTitle: (i) => (i.users.length ? i.users.join('\n') : undefined),
        cell: (i) => String(i.containers),
      },
      {
        id: 'state',
        header: t('ui3.docker.i.state'),
        width: 140,
        optional: true,
        sortValue: (i) => (i.containers ? 0 : i.dangling ? 2 : 1),
        filterValue: (i) =>
          i.containers
            ? t('ui3.docker.i.inUse')
            : i.dangling
              ? t('ui3.docker.i.dangling')
              : t('docker.i.unused'),
        cell: (i) =>
          i.containers ? (
            <StatusIndicator status="ok" label={t('ui3.docker.i.inUse')} />
          ) : i.dangling ? (
            <StatusIndicator status="unknown" label={t('ui3.docker.i.dangling')} />
          ) : (
            <StatusIndicator status="stopped" label={t('docker.i.unused')} />
          ),
      },
      {
        id: 'digest',
        header: 'Digest',
        width: 200,
        optional: true,
        defaultHidden: true,
        className: 'font-mono text-mono',
        selectable: true,
        cellTitle: (i) => i.digest || undefined,
        cell: (i) => <span className="truncate">{i.digest || DASH}</span>,
      },
    ],
    [],
  );

  if (list.error && !list.data) {
    return <TabLoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  const one = chosen.length === 1 ? chosen[0]! : null;
  const actions: ToolbarAction[] = [
    {
      id: 'pull',
      label: t('docker.i.pull'),
      icon: <Download />,
      // The tab's one main action (ADR-0035 §8).
      variant: 'primary',
      pinned: true,
      onSelect: () => setDialog({ kind: 'pull' }),
    },
    {
      id: 'tag',
      label: t('docker.i.tag'),
      icon: <Tag />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'tag', image: one }),
    },
    {
      id: 'push',
      label: t('docker.i.push'),
      icon: <Upload />,
      iconOnly: true,
      disabled: !one || one.repository === '<none>',
      onSelect: () => one && setDialog({ kind: 'push', image: one }),
    },
    {
      id: 'inspect',
      label: t('docker.inspect'),
      icon: <FileSearch />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'inspect', image: one }),
    },
    {
      id: 'copy',
      label: t('docker.c.copyId'),
      icon: <Copy />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && void copyText(one.id),
    },
    {
      id: 'remove',
      label: t('docker.i.remove'),
      icon: <Trash2 />,
      iconOnly: true,
      variant: 'danger',
      separatorBefore: true,
      disabled: busy || !chosen.length,
      onSelect: () => void remove(chosen, false),
    },
  ];
  const toolbar = (
    <>
      <Toolbar label={t('ui3.docker.i.toolbar')} bordered={false}>
        <SearchInput
          className="w-56 min-w-32 shrink"
          aria-label={t('docker.filter')}
          placeholder={t('ui3.docker.i.filter')}
          value={filter}
          onValueChange={setFilter}
        />
        <ToolbarActions actions={actions} />
        <ToolbarGroup className="flex shrink-0 items-center gap-1">
          <IconButton
            label={t('docker.i.onlyUnused', { n: unused.length })}
            icon={<Filter />}
            pressed={onlyUnused}
            onClick={() => setOnlyUnused(!onlyUnused)}
          />
          <IconButton
            label={t('ui3.docker.i.groupRepo')}
            icon={<ListTree />}
            pressed={grouped}
            onClick={() => setGrouped(!grouped)}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          />
        </ToolbarGroup>
      </Toolbar>
      {onlyUnused && (
        <p className="border-t border-border px-(--pad-x) py-1 text-caption text-muted-foreground">
          {t('ui3.docker.i.unusedNote', { n: unused.length })}
        </p>
      )}
    </>
  );
  return (
    <PanelLayout>
      <DetailsSplit
        id="docker.images.details"
        details={
          one && (
            <ImageDetails
              image={one}
              onTag={() => setDialog({ kind: 'tag', image: one })}
              onPush={() => setDialog({ kind: 'push', image: one })}
              onInspect={() => setDialog({ kind: 'inspect', image: one })}
            />
          )
        }
      >
        <Panel toolbar={toolbar} className="flex-1">
          <DataTable<Row>
            className="min-h-0 flex-1"
            label={t('docker.tab.images')}
            tableId="docker.images"
            rows={rows}
            columns={columns}
            getRowId={key}
            selected={selected}
            onSelectionChange={(s) => setSelected(s)}
            onActivate={(r) => r[0] && setDialog({ kind: 'inspect', image: r[0] })}
            onDelete={(r) => void remove(r, false)}
            contextMenu={menu}
            typeahead={(i) => i.repository}
            defaultSort={{ column: 'repo', direction: 'asc' }}
            filterText={filter}
            onClearFilter={() => {
              setFilter('');
              setOnlyUnused(false);
            }}
            groupBy={grouped ? byRepository : undefined}
            loading={list.loading}
            error={list.error ? describeServerError(list.error) : null}
            onRetry={list.reload}
            empty={
              <ListEmpty
                icon={<Layers />}
                title={t('docker.i.none')}
                filtered={(!!filter || onlyUnused) && images.length > 0}
                onReset={() => {
                  setFilter('');
                  setOnlyUnused(false);
                }}
              />
            }
          />
        </Panel>
      </DetailsSplit>
      {dialog?.kind === 'pull' && (
        <PromptDialog
          title={t('docker.i.pull')}
          description={t('docker.i.pullHint')}
          submit={t('docker.i.pullRun')}
          fields={[
            {
              id: 'ref',
              label: t('docker.i.reference'),
              placeholder: 'nginx:1.27-alpine',
              check: validImageRef,
            },
          ]}
          onSubmit={(v) => pull(v.ref!)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'tag' && (
        <PromptDialog
          title={t('docker.i.tag')}
          description={imageRef(dialog.image)}
          submit={t('docker.i.tagRun')}
          fields={[
            {
              id: 'target',
              label: t('docker.i.newTag'),
              placeholder: 'registry.example.com/app:1.0',
              check: validImageRef,
            },
          ]}
          onSubmit={async (v) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.imageAction(
                  sessionId,
                  {
                    type: 'tag',
                    source:
                      dialog.image.repository === '<none>'
                        ? dialog.image.id
                        : imageRef(dialog.image),
                    target: v.target!,
                  },
                  sudo,
                  confirmed,
                ),
              t('docker.i.tagged'),
            );
            list.reload();
            return ok;
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'push' && (
        <PromptDialog
          title={t('docker.i.push')}
          description={t('docker.i.pushHint')}
          submit={t('docker.i.pushRun')}
          fields={[
            {
              id: 'ref',
              label: t('docker.i.reference'),
              initial: imageRef(dialog.image),
              check: validImageRef,
            },
          ]}
          onSubmit={(v) =>
            runAction(
              (confirmed) =>
                dockerApi.imageAction(
                  sessionId,
                  { type: 'push', reference: v.ref! },
                  sudo,
                  confirmed,
                ),
              t('docker.i.pushed'),
              [t('ui3.docker.i.note.push', { ref: v.ref! })],
            )
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'inspect' && (
        <InspectDialog
          sessionId={sessionId}
          sudo={sudo}
          kind="image"
          name={dialog.image.id}
          title={imageRef(dialog.image)}
          onClose={() => setDialog(null)}
        />
      )}
    </PanelLayout>
  );
}

/** Before removing images: which containers use them and what happens (ТЗ §16). */
export function removeNotes(targets: readonly Row[], force: boolean): string[] {
  const notes = [
    t('ui3.docker.i.note.remove', { refs: nameList(targets.map((i) => imageRef(i))) }),
  ];
  for (const i of targets) {
    if (!i.users.length && !i.containers) continue;
    const users = i.users.length ? nameList(i.users) : String(i.containers);
    notes.push(
      force
        ? t('ui3.docker.i.note.usedForce', { ref: imageRef(i), containers: users })
        : t('ui3.docker.i.note.used', { ref: imageRef(i), containers: users }),
    );
  }
  return notes;
}

/** The selected image: what it is, where it came from and who uses it. */
function ImageDetails({
  image: i,
  onTag,
  onPush,
  onInspect,
}: {
  image: Row;
  onTag: () => void;
  onPush: () => void;
  onInspect: () => void;
}) {
  const tagged = i.repository !== '<none>';
  return (
    <DetailsPanel
      title={tagged ? imageRef(i) : shortId(i.id)}
      actions={
        <>
          <IconButton label={t('docker.i.tag')} icon={<Tag />} onClick={onTag} />
          <IconButton
            label={t('docker.i.push')}
            icon={<Upload />}
            disabled={!tagged}
            onClick={onPush}
          />
          <IconButton label={t('docker.inspect')} icon={<FileSearch />} onClick={onInspect} />
        </>
      }
      status={
        i.containers ? (
          <StatusIndicator status="ok" label={t('ui3.docker.i.inUse')} />
        ) : i.dangling ? (
          <StatusIndicator status="unknown" label={t('ui3.docker.i.dangling')} />
        ) : (
          <StatusIndicator status="stopped" label={t('docker.i.unused')} />
        )
      }
    >
      <Facts>
        <Fact label={t('docker.i.repository')}>{tagged ? i.repository : null}</Fact>
        <Fact label={t('docker.i.tagCol')}>{i.tag === '<none>' ? null : i.tag}</Fact>
        <Fact label={t('ui3.docker.i.id')} mono>
          {shortId(i.id)}
        </Fact>
        <Fact label="Digest" mono>
          {i.digest}
        </Fact>
        <Fact label={t('docker.i.size')}>{i.size}</Fact>
        <Fact label={t('docker.i.created')}>{i.createdSince || i.createdAt}</Fact>
      </Facts>
      <section className="flex flex-col gap-1">
        <DetailsHeading>
          {t('docker.i.containers')} · {i.users.length || i.containers}
        </DetailsHeading>
        {i.users.length ? (
          <ul className="flex flex-col gap-0.5 text-body">
            {i.users.map((c) => (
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
