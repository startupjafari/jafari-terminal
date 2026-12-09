import { useMemo, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  CopyPlus,
  Play,
  Replace,
  RotateCw,
  SkipForward,
  X,
} from 'lucide-react';
import type { ConflictPolicy, TransferInfo } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { transferName } from '../../app/notices';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { useFiles } from '../../stores/files';
import { toast } from '../../stores/toasts';
import { formatEta, formatSize } from './format';
import { Badge } from '../../shared/ui/badge';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { DetailsSplit } from '../../shared/ui/details-split';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { ProgressBar } from '../../shared/ui/usage-bar';
import { Choice } from '../../components/Choice';

const STATE_LABEL: Record<string, string> = {
  queued: 'в очереди',
  running: 'передача',
  conflict: 'имя занято',
  done: 'готово',
  skipped: 'пропущено',
  failed: 'ошибка',
  cancelled: 'отменено',
};

/** A failed transfer whose part survived: a retry continues it. */
const resumable = (t: TransferInfo) => t.state === 'failed' && t.resumedFrom > 0;
const finished = (t: TransferInfo) => ['done', 'skipped', 'failed', 'cancelled'].includes(t.state);

const POLICIES: { value: ConflictPolicy; label: string }[] = [
  { value: 'ask', label: 'спрашивать' },
  { value: 'overwrite', label: 'заменять' },
  { value: 'rename', label: 'сохранять обе' },
  { value: 'skip', label: 'пропускать' },
];

const run = (f: () => Promise<unknown>) => f().catch((e) => toast.error(describeError(e)));

const stateText = (x: TransferInfo) =>
  x.state === 'running' && x.resumedFrom > 0
    ? 'докачка'
    : resumable(x)
      ? 'прервано'
      : (STATE_LABEL[x.state] ?? x.state);

/** Share done, 0..1; `null` while the size is unknown (the bar runs). */
function progressOf(x: TransferInfo): number | null {
  if (x.size > 0) return Math.min(1, x.transferred / x.size);
  return x.state === 'done' ? 1 : x.state === 'running' ? null : 0;
}

/** What can be done with a transfer now: decide a conflict, retry, cancel. */
function Actions({ x }: { x: TransferInfo }) {
  const name = transferName(x);
  // Row controls (`--h-control-row`), whatever the table around provides.
  return (
    <ControlSizeProvider size="sm">
      <span className="flex items-center gap-0.5">
        {x.state === 'conflict' && (
          <>
            <IconButton
              label={t('ui3.terminal.transfers.overwrite', { name })}
              icon={<Replace size={16} />}
              onClick={() => run(() => api.transferResolve(x.id, 'overwrite'))}
            />
            <IconButton
              label={t('ui3.terminal.transfers.keepBoth')}
              icon={<CopyPlus size={16} />}
              onClick={() => run(() => api.transferResolve(x.id, 'rename'))}
            />
            <IconButton
              label={t('ui3.terminal.transfers.skip')}
              icon={<SkipForward size={16} />}
              onClick={() => run(() => api.transferResolve(x.id, 'skip'))}
            />
          </>
        )}
        {(x.state === 'failed' || x.state === 'cancelled') && (
          <IconButton
            label={
              resumable(x)
                ? `Продолжить ${name} с ${formatSize(x.resumedFrom)}`
                : `Повторить ${name}`
            }
            icon={resumable(x) ? <Play size={16} /> : <RotateCw size={16} />}
            onClick={() => run(() => api.transferRetry(x.id))}
          />
        )}
        {!finished(x) && (
          <IconButton
            label={`Отменить ${name}`}
            icon={<X size={16} />}
            onClick={() => run(() => api.transferCancel(x.id))}
          />
        )}
      </span>
    </ControlSizeProvider>
  );
}

const COLUMNS: DataTableColumn<TransferInfo>[] = [
  {
    id: 'name',
    header: t('ui3.terminal.transfers.file'),
    width: 200,
    minWidth: 120,
    maxWidth: 420,
    grow: true,
    pinned: true,
    sortValue: (x) => transferName(x),
    cellTitle: (x) => `${x.localPath} ⇄ ${x.remotePath}`,
    cell: (x) => <span className="truncate">{transferName(x)}</span>,
  },
  {
    id: 'direction',
    header: t('ui3.terminal.transfers.direction'),
    width: 120,
    sortValue: (x) => x.direction,
    cell: (x) =>
      x.direction === 'upload' ? (
        <span className="flex items-center gap-1">
          <ArrowUp size={14} aria-hidden className="shrink-0 text-primary" />
          {t('ui3.terminal.transfers.upload')}
        </span>
      ) : (
        <span className="flex items-center gap-1">
          <ArrowDown size={14} aria-hidden className="shrink-0 text-success" />
          {t('ui3.terminal.transfers.download')}
        </span>
      ),
  },
  {
    id: 'progress',
    header: t('ui3.terminal.transfers.progress'),
    width: 140,
    sortValue: (x) => progressOf(x),
    cell: (x) => (
      <ProgressBar
        label={`${transferName(x)}: ${stateText(x)}`}
        value={progressOf(x)}
        tone={x.state === 'failed' ? 'danger' : x.state === 'done' ? 'success' : 'primary'}
      />
    ),
  },
  {
    id: 'amount',
    header: t('ui3.terminal.transfers.amount'),
    width: 148,
    align: 'end',
    className: 'text-caption text-muted-foreground tabular-nums',
    sortValue: (x) => x.transferred,
    cell: (x) => `${formatSize(x.transferred)} / ${x.size > 0 ? formatSize(x.size) : '—'}`,
  },
  {
    id: 'speed',
    header: t('ui3.terminal.transfers.speed'),
    width: 96,
    align: 'end',
    className: 'text-caption text-muted-foreground tabular-nums',
    sortValue: (x) => (x.state === 'running' ? x.bytesPerSec : null),
    cellTitle: (x) => {
      const eta = x.state === 'running' ? formatEta(x.size - x.transferred, x.bytesPerSec) : '';
      return eta ? `${t('ui3.terminal.transfers.eta')} ${eta}` : undefined;
    },
    cell: (x) =>
      x.state === 'running' && x.bytesPerSec > 0 ? `${formatSize(x.bytesPerSec)}/с` : '—',
  },
  {
    id: 'state',
    header: t('ui3.terminal.transfers.state'),
    width: 112,
    sortValue: (x) => x.state,
    cellTitle: (x) => x.error ?? undefined,
    cell: (x) => (
      <span
        className={cn(
          'text-caption',
          x.state === 'failed'
            ? 'text-destructive'
            : x.state === 'conflict'
              ? 'text-warning'
              : 'text-muted-foreground',
        )}
      >
        {stateText(x)}
      </span>
    ),
  },
  {
    id: 'actions',
    header: '',
    width: 96,
    cell: (x) => <Actions x={x} />,
  },
];

const idOf = (x: TransferInfo) => x.id;

/** This browser's transfers, newest first (stable while the store is unchanged). */
export function useBrowserTransfers(browserId: string | undefined): TransferInfo[] {
  const all = useFiles((s) => s.transfers);
  return useMemo(
    () => (browserId ? Object.values(all).filter((x) => x.browserId === browserId) : []).reverse(),
    [all, browserId],
  );
}

/**
 * The transfer queue of a file manager: its own card under the panels
 * (ADR-0035 §8), there only while this browser has transfers. It folds to its
 * one-line header («Передачи (N)») and remembers whether it was open; open — a
 * table: file, direction, progress, done/total, speed, state and what can be
 * done (decide a name conflict, retry, cancel). The conflict policy defaults to
 * «спрашивать»: nothing is replaced without a choice made here. Its height is
 * the work area's (`FilesWorkArea`: a resizable split under the panels).
 */
export function TransferList({ transfers }: { transfers: readonly TransferInfo[] }) {
  const policy = useFiles((s) => s.policy);
  const open = useFiles((s) => s.transfersOpen);
  const { setPolicy, setTransfersOpen: setOpen } = useFiles.getState();
  const active = transfers.filter((x) => x.state === 'running' || x.state === 'queued');
  const conflicts = transfers.filter((x) => x.state === 'conflict').length;

  if (transfers.length === 0) return null;
  return (
    <Panel
      aria-label="Очередь передач"
      className={open ? 'flex-1' : 'shrink-0'}
      title={
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-ml-1 flex h-(--h-control) items-center gap-1 rounded-lg px-1 hover:bg-accent"
        >
          <ChevronRight
            size={16}
            className={cn(
              'text-muted-foreground transition-transform duration-(--motion-micro)',
              open && 'rotate-90',
            )}
            aria-hidden
          />
          Передачи ({transfers.length})
        </button>
      }
      description={
        active.length > 0 || conflicts > 0 ? (
          <span className="flex items-center gap-2">
            {active.length > 0 && <Badge variant="default">активно {active.length}</Badge>}
            {conflicts > 0 && (
              <Badge variant="warning">
                {t('ui3.terminal.transfers.conflicts', { n: conflicts })}
              </Badge>
            )}
          </span>
        ) : undefined
      }
      actions={
        open ? (
          <>
            <label className="flex items-center gap-2 text-caption whitespace-nowrap text-muted-foreground">
              При совпадении имён
              <Choice<ConflictPolicy>
                label="Политика конфликтов"
                className="min-w-36"
                value={policy}
                onChange={setPolicy}
                options={POLICIES}
              />
            </label>
            <Button
              disabled={!transfers.some(finished)}
              onClick={() =>
                run(async () => {
                  await api.transfersClear();
                  await useFiles.getState().loadTransfers();
                })
              }
            >
              Очистить завершённые
            </Button>
          </>
        ) : undefined
      }
    >
      {open && (
        <DataTable
          label="Передачи"
          tableId="files.transfers"
          rows={transfers}
          columns={COLUMNS}
          getRowId={idOf}
          className="min-h-0 flex-1"
        />
      )}
    </Panel>
  );
}

/** Default height of the open transfer queue: its header, the table's and four rows. */
const TRANSFERS_DEFAULT = 208;

/**
 * A file manager's work area (ADR-0035 §8): the two panels on top, the
 * transfer queue under them while there is one, as the second pane of a
 * vertical split. Open, its height is the split's (remembered, the gutter has
 * the splitter keys); folded, the pane shrinks to the card's one-line header
 * and the gutter hides. The queue card is never remounted by folding (its
 * toggle keeps the keyboard focus) and the panels' split stays mounted.
 */
export function FilesWorkArea({
  browserId,
  children,
}: {
  browserId: string | undefined;
  /** The panels (`FilesPanels`). */
  children: ReactNode;
}) {
  const transfers = useBrowserTransfers(browserId);
  const open = useFiles((s) => s.transfersOpen);
  const any = transfers.length > 0;
  return (
    <PanelLayout>
      <DetailsSplit
        direction="vertical"
        id="files.transfers"
        defaultSize={TRANSFERS_DEFAULT}
        minSize={120}
        minOtherSize={200}
        label={t('ui4.files.transfersResize')}
        // Folded: the header's own height (`!` beats the split's inline basis), no gutter.
        className={cn(!open && '[&>[data-slot=split-pane-divider]]:invisible')}
        secondClassName={cn(!open && 'flex-[0_0_auto]!')}
        details={any ? <TransferList transfers={transfers} /> : null}
      >
        {children}
      </DetailsSplit>
    </PanelLayout>
  );
}
