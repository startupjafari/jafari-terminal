import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileArchive, FolderInput, ListTree, PackagePlus } from 'lucide-react';
import type {
  ArchiveEntry,
  ArchiveFormat,
  ArchiveListing,
  ServerCapabilities,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { IconButton } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../shared/ui/dropdown-menu';
import { EmptyState } from '../../../shared/ui/empty-state';
import { LoadingState } from '../../../shared/ui/loading-state';
import { useFiles, viewOf } from '../../../stores/files';
import { bytes, DASH } from '../../metrics/format';
import { systemApi } from './api';
import { archiveName, archiveTypeOf, extractDir, formatsOf, joinPath } from './archive';
import { describeSystemError, useCaps, useSystemRunner, type SystemRunner } from './runner';
import { ErrorLine, Note } from './ui';

/**
 * Archives in the server's file manager (ТЗ §5 «Архивирование и
 * распаковка»): pack the selection, look inside an archive, unpack it —
 * on the server, nothing goes through this computer.
 */
export function ArchiveMenu({ sessionId, viewId }: { sessionId: string; viewId: string }) {
  const caps = useCaps(sessionId);
  const panel = useFiles((s) => viewOf(s, viewId).remote);
  const hasBrowser = useFiles((s) => !!viewOf(s, viewId).browser);
  const runner = useSystemRunner(sessionId);
  const [dialog, setDialog] = useState<'create' | 'list' | 'extract' | null>(null);

  const selected = panel.entries.filter((e) => panel.selected.includes(e.path));
  const one = selected.length === 1 ? selected[0]! : null;
  const archive = one && one.kind === 'file' && archiveTypeOf(one.name) ? one : null;
  const formats = caps ? formatsOf(caps) : [];
  if (!hasBrowser || !caps?.posix) return null;

  const items: {
    label: string;
    icon: ReactNode;
    disabled: boolean;
    hint?: string;
    onSelect: () => void;
  }[] = [
    {
      label: t('arc.create'),
      icon: <PackagePlus size={16} />,
      disabled: selected.length === 0 || formats.length === 0,
      hint: formats.length === 0 ? t('arc.noTar') : undefined,
      onSelect: () => setDialog('create'),
    },
    {
      label: t('arc.list'),
      icon: <ListTree size={16} />,
      disabled: !archive,
      onSelect: () => setDialog('list'),
    },
    {
      label: t('arc.extract'),
      icon: <FolderInput size={16} />,
      disabled: !archive,
      onSelect: () => setDialog('extract'),
    },
  ];

  const refresh = () => void useFiles.getState().refresh(viewId, 'remote');

  return (
    <>
      {/* A default-size IconButton: as high as the files toolbar's other controls
          (`--h-control`), no size of its own. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            label={t('arc.menu')}
            icon={<FileArchive size={16} aria-hidden />}
            className="shrink-0"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent aria-label={t('arc.menu')} align="end" className="min-w-60">
          {items.map((it) => (
            <DropdownMenuItem key={it.label} disabled={it.disabled} onSelect={it.onSelect}>
              {it.icon}
              <span className="flex-1 truncate">{it.label}</span>
              {it.hint && <span className="text-caption text-muted-foreground">{it.hint}</span>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog === 'create' && (
        <CreateDialog
          sessionId={sessionId}
          dir={panel.path}
          names={selected.map((e) => e.name)}
          existing={panel.entries.map((e) => e.name)}
          formats={formats}
          runner={runner}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
      {dialog === 'list' && archive && (
        <ListDialog
          sessionId={sessionId}
          path={archive.path}
          runner={runner}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'extract' && archive && (
        <ExtractDialog
          sessionId={sessionId}
          path={archive.path}
          dir={panel.path}
          name={archive.name}
          caps={caps}
          runner={runner}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
      {runner.dialog}
    </>
  );
}

function CreateDialog({
  sessionId,
  dir,
  names,
  existing,
  formats,
  runner,
  onClose,
  onDone,
}: {
  sessionId: string;
  dir: string;
  names: string[];
  existing: string[];
  formats: ArchiveFormat[];
  runner: SystemRunner;
  onClose: () => void;
  onDone: () => void;
}) {
  const [format, setFormat] = useState<ArchiveFormat>(formats[0]!);
  const [name, setName] = useState(() => archiveName(names, formats[0]!));
  const [busy, setBusy] = useState(false);
  const exists = existing.includes(name.trim());
  const valid = name.trim() !== '' && !name.includes('/') && archiveTypeOf(name) !== null;
  const run = async () => {
    setBusy(true);
    const ok = await runner.act(
      (sudo, confirmed) =>
        systemApi.archiveCreate(
          sessionId,
          dir,
          names,
          joinPath(dir, name),
          format,
          sudo,
          confirmed,
        ),
      t('arc.created', { name }),
    );
    setBusy(false);
    if (ok) {
      onDone();
      onClose();
    }
  };
  return (
    <Dialog
      open
      width={480}
      title={t('arc.createTitle')}
      description={t('arc.createText', { n: names.length, dir })}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('arc.createRun'),
            disabled: !valid || exists,
            busy,
            onClick: () => void run(),
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t('arc.format')}>
          {(id) => (
            <Choice
              id={id}
              value={format}
              onChange={(f) => {
                setFormat(f);
                setName(archiveName(names, f));
              }}
              options={formats.map((f) => ({ value: f, label: t(`arc.fmt.${f}`) }))}
            />
          )}
        </Field>
        <Field
          label={t('arc.name')}
          error={!valid ? t('arc.badName') : exists ? t('arc.exists') : null}
        >
          {(id) => (
            <TextInput
              id={id}
              data-autofocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              spellCheck={false}
            />
          )}
        </Field>
        <p className="max-h-24 overflow-auto font-mono text-mono text-muted-foreground">
          {names.join(', ')}
        </p>
      </div>
    </Dialog>
  );
}

function useListing(sessionId: string, path: string, runner: SystemRunner) {
  const [listing, setListing] = useState<ArchiveListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const sudo = await runner.sudo();
        if (!sudo || !alive) return;
        const l = await systemApi.archiveList(sessionId, path, sudo);
        if (alive) setListing(l);
      } catch (e) {
        if (alive) setError(describeSystemError(e));
      }
    })();
    return () => {
      alive = false;
    };
    // The runner keeps the same sudo rules for the dialog's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, path]);
  return { listing, error };
}

function ListDialog({
  sessionId,
  path,
  runner,
  onClose,
}: {
  sessionId: string;
  path: string;
  runner: SystemRunner;
  onClose: () => void;
}) {
  const { listing, error } = useListing(sessionId, path, runner);
  const columns: DataTableColumn<ArchiveEntry>[] = useMemo(
    () => [
      {
        id: 'path',
        header: t('arc.member'),
        width: 360,
        grow: true,
        cell: (e) => (
          <span className="font-mono">
            {e.path}
            {e.linkTarget && <span className="text-muted-foreground"> → {e.linkTarget}</span>}
          </span>
        ),
        cellTitle: (e) => e.path,
        sortValue: (e) => e.path,
      },
      {
        id: 'size',
        header: t('stor.size'),
        width: 90,
        align: 'end',
        cell: (e) => (e.kind === 'dir' ? DASH : bytes(e.size)),
        sortValue: (e) => e.size,
        descFirst: true,
      },
      {
        id: 'modified',
        header: t('stor.modified'),
        width: 140,
        cell: (e) => e.modified,
        sortValue: (e) => e.modified,
      },
      {
        id: 'mode',
        header: t('arc.mode'),
        width: 100,
        optional: true,
        cell: (e) => e.mode ?? DASH,
      },
    ],
    [],
  );
  return (
    <Dialog open width={760} title={t('arc.listTitle')} description={path} onClose={onClose}>
      {/* A fixed share of the window so the table has a height to scroll in; the table is
          there from the start (its own column skeleton while the listing loads). */}
      <div className="flex h-[min(60vh,26rem)] min-h-0 flex-col gap-2">
        {listing && <ListingNotes listing={listing} />}
        {/* The listing as a framed area of the dialog (no card in a card). */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg ring-1 ring-border">
          <DataTable
            label={t('arc.listTitle')}
            tableId="server.archive.list"
            rows={listing?.entries ?? []}
            columns={columns}
            getRowId={(e) => e.path}
            loading={!listing && !error}
            error={error}
            className="min-h-0 flex-1"
            empty={<EmptyState title={t('arc.empty')} fill={false} />}
          />
        </div>
      </div>
    </Dialog>
  );
}

function ListingNotes({ listing }: { listing: ArchiveListing }) {
  return (
    <>
      <p className="text-caption text-muted-foreground tabular-nums">
        {t('arc.summary', { n: listing.entriesTotal, size: bytes(listing.totalBytes) })}
      </p>
      {listing.error && <ErrorLine text={listing.error} className="rounded-lg border" />}
      {listing.unsafePaths.length > 0 && (
        <Note tone="warn">
          {t('arc.unsafe', { paths: listing.unsafePaths.slice(0, 5).join(', ') })}
        </Note>
      )}
      {listing.entriesTotal > listing.entries.length && (
        <Note>{t('arc.cut', { n: listing.entries.length })}</Note>
      )}
    </>
  );
}

function ExtractDialog({
  sessionId,
  path,
  dir,
  name,
  caps,
  runner,
  onClose,
  onDone,
}: {
  sessionId: string;
  path: string;
  dir: string;
  name: string;
  caps: ServerCapabilities;
  runner: SystemRunner;
  onClose: () => void;
  onDone: () => void;
}) {
  const { listing, error } = useListing(sessionId, path, runner);
  const [dest, setDest] = useState(() => extractDir(dir, name));
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const zip = archiveTypeOf(name) === 'zip';
  const missingTool = zip ? !caps.tools.includes('unzip') : !caps.tools.includes('tar');
  const blocked = !!listing && (listing.unsafePaths.length > 0 || !!listing.error);
  const valid = dest.startsWith('/') && !/[\n\r]/.test(dest);
  const run = async () => {
    setBusy(true);
    const ok = await runner.act(
      (sudo, confirmed) =>
        systemApi.archiveExtract(sessionId, path, dest, overwrite, sudo, confirmed),
      t('arc.extracted', { dest }),
    );
    setBusy(false);
    if (ok) {
      onDone();
      onClose();
    }
  };
  return (
    <Dialog
      open
      width={520}
      title={t('arc.extractTitle')}
      description={path}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('arc.extractRun'),
            disabled: !valid || blocked || missingTool || !listing,
            busy,
            destructive: overwrite,
            onClick: () => void run(),
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        {missingTool && <Note tone="warn">{zip ? t('arc.noUnzip') : t('arc.noTar')}</Note>}
        {error && <ErrorLine text={error} className="rounded-lg border" />}
        {!listing && !error && <LoadingState variant="inline" />}
        {listing && <ListingNotes listing={listing} />}
        <Field label={t('arc.dest')} error={valid ? null : t('stor.badPath')}>
          {(id) => (
            <TextInput
              id={id}
              data-autofocus
              value={dest}
              onChange={(e) => setDest(e.target.value)}
              spellCheck={false}
              className="font-mono"
            />
          )}
        </Field>
        <label className="flex items-start gap-2 text-body">
          <Checkbox checked={overwrite} onCheckedChange={(v) => setOverwrite(v === true)} />
          <span>
            {t('arc.overwrite')}
            <span className="block text-caption text-muted-foreground">
              {t('arc.overwriteHint')}
            </span>
          </span>
        </label>
      </div>
    </Dialog>
  );
}
