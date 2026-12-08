import { useMemo, useState } from 'react';
import { Download, FileSearch, RefreshCw, Tag, Trash2, Upload } from 'lucide-react';
import type { DockerImage, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Input } from '../../../shared/ui/input';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { dockerApi } from './api';
import { InspectDialog } from './ContainersTab';
import { imageRef, shortId, unusedImages, validImageRef } from './model';
import { copyText, LoadError, PromptDialog, runAction, type Loaded } from './shared';

type Dialog =
  | { kind: 'pull' }
  | { kind: 'push'; image: DockerImage }
  | { kind: 'tag'; image: DockerImage }
  | { kind: 'inspect'; image: DockerImage }
  | null;

/** Images (ТЗ §7): list, tags, size, created; pull, push, tag, inspect, remove, unused. */
export function ImagesTab({
  sessionId,
  sudo,
  list,
}: {
  sessionId: string;
  sudo: SudoChoice;
  list: Loaded<DockerImage[]>;
}) {
  const [filter, setFilter] = useState('');
  const [onlyUnused, setOnlyUnused] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const images = useMemo(() => list.data ?? [], [list.data]);
  const unused = useMemo(() => unusedImages(images), [images]);
  const key = (i: DockerImage) => `${i.id}|${i.repository}|${i.tag}`;
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (onlyUnused ? unused : images).filter(
      (i) => !q || imageRef(i).toLowerCase().includes(q) || i.id.includes(q),
    );
  }, [images, unused, onlyUnused, filter]);
  const chosen = rows.filter((r) => selected.includes(key(r)));

  const remove = async (targets: DockerImage[], force: boolean) => {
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
      );
      list.reload();
    } finally {
      setBusy(false);
    }
  };

  const menu = (targets: DockerImage[]): CtxItem[] => {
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
      'separator',
      { label: t('docker.i.remove'), action: () => void remove(targets, false) },
      { label: t('docker.i.removeForce'), action: () => void remove(targets, true) },
    ];
  };

  const pull = async (reference: string) => {
    const ok = await runAction(
      (confirmed) => dockerApi.imageAction(sessionId, { type: 'pull', reference }, sudo, confirmed),
      t('docker.i.pulled', { ref: reference }),
    );
    list.reload();
    return ok;
  };

  const columns = useMemo<DataTableColumn<DockerImage>[]>(
    () => [
      {
        id: 'repo',
        header: t('docker.i.repository'),
        width: 260,
        grow: true,
        sortValue: (i) => i.repository,
        cellTitle: (i) => i.repository,
        cell: (i) => (
          <span className={cn('truncate', i.dangling && 'text-muted-foreground')}>
            {i.repository}
          </span>
        ),
      },
      {
        id: 'tag',
        header: t('docker.i.tagCol'),
        width: 130,
        sortValue: (i) => i.tag,
        cell: (i) => <span className="truncate">{i.tag}</span>,
      },
      {
        id: 'id',
        header: 'ID',
        width: 110,
        optional: true,
        className: 'font-mono text-xs',
        selectable: true,
        cell: (i) => shortId(i.id),
      },
      {
        id: 'size',
        header: t('docker.i.size'),
        width: 100,
        align: 'end',
        descFirst: true,
        sortValue: (i) => i.sizeBytes ?? -1,
        cell: (i) => i.size,
      },
      {
        id: 'created',
        header: t('docker.i.created'),
        width: 150,
        descFirst: true,
        optional: true,
        sortValue: (i) => i.createdAt,
        cellTitle: (i) => i.createdAt,
        cell: (i) => i.createdSince || i.createdAt,
      },
      {
        id: 'used',
        header: t('docker.i.containers'),
        width: 100,
        align: 'end',
        optional: true,
        sortValue: (i) => i.containers,
        cell: (i) =>
          i.containers ? (
            String(i.containers)
          ) : (
            <span className="text-muted-foreground">{t('docker.i.unused')}</span>
          ),
      },
    ],
    [],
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
        <Button size="sm" icon={<Download size={16} />} onClick={() => setDialog({ kind: 'pull' })}>
          {t('docker.i.pull')}
        </Button>
        <IconButton
          label={t('docker.i.tag')}
          icon={<Tag size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'tag', image: one })}
        />
        <IconButton
          label={t('docker.i.push')}
          icon={<Upload size={16} />}
          disabled={!one || one.repository === '<none>'}
          onClick={() => one && setDialog({ kind: 'push', image: one })}
        />
        <IconButton
          label={t('docker.inspect')}
          icon={<FileSearch size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'inspect', image: one })}
        />
        <IconButton
          label={t('docker.i.remove')}
          icon={<Trash2 size={16} />}
          disabled={busy || !chosen.length}
          onClick={() => void remove(chosen, false)}
        />
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-2 text-caption text-muted-foreground">
            <ToggleSwitch checked={onlyUnused} onChange={setOnlyUnused} />
            {t('docker.i.onlyUnused', { n: unused.length })}
          </label>
          <Button
            size="sm"
            icon={<RefreshCw size={16} className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          >
            {t('caps.refresh')}
          </Button>
        </div>
      </div>
      <DataTable<DockerImage>
        className="min-h-0 flex-1"
        label={t('docker.tab.images')}
        tableId="docker.images"
        rows={rows}
        columns={columns}
        getRowId={key}
        selected={selected}
        onSelectionChange={(s) => setSelected(s)}
        onActivate={(r) => r[0] && setDialog({ kind: 'inspect', image: r[0] })}
        contextMenu={menu}
        typeahead={(i) => i.repository}
        defaultSort={{ column: 'repo', direction: 'asc' }}
        empty={
          <p className="p-4 text-sm text-muted-foreground">
            {list.loading ? t('live.loading') : t('docker.i.none')}
          </p>
        }
      />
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
    </div>
  );
}
