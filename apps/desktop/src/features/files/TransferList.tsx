import { useMemo } from 'react';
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
  return (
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

/**
 * The transfer queue of a file manager: a bottom panel that folds to its one-line
 * header («Передачи (N)») and remembers whether it was open. Open with nothing in
 * it, it is one line more, not a block; with transfers — a table: file, direction,
 * progress, done/total, speed, state and what can be done (decide a name conflict,
 * retry, cancel). The conflict policy defaults to «спрашивать»: nothing is replaced
 * without a choice made here.
 */
export function TransferList({ browserId }: { browserId: string | undefined }) {
  const all = useFiles((s) => s.transfers);
  // Newest first.
  const transfers = useMemo(
    () => (browserId ? Object.values(all).filter((x) => x.browserId === browserId) : []).reverse(),
    [all, browserId],
  );
  const policy = useFiles((s) => s.policy);
  const open = useFiles((s) => s.transfersOpen);
  const { setPolicy, setTransfersOpen: setOpen } = useFiles.getState();
  const active = transfers.filter((x) => x.state === 'running' || x.state === 'queued');
  const conflicts = transfers.filter((x) => x.state === 'conflict').length;

  return (
    <section
      aria-label="Очередь передач"
      className={cn(
        'flex shrink-0 flex-col overflow-hidden border-t border-border bg-card',
        open && transfers.length > 0 && 'h-48',
      )}
    >
      <header className="flex h-(--h-md) shrink-0 items-center gap-2 px-1 text-caption">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex h-(--control-sm) items-center gap-1 rounded-md px-1 text-label font-medium hover:bg-accent"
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
        {active.length > 0 && <Badge variant="default">активно {active.length}</Badge>}
        {conflicts > 0 && (
          <Badge variant="warning">
            {t('ui3.terminal.transfers.conflicts', { n: conflicts })}
          </Badge>
        )}
        {open && (
          <>
            <label className="ml-auto flex items-center gap-2 whitespace-nowrap text-muted-foreground">
              При совпадении имён
              <Choice<ConflictPolicy>
                label="Политика конфликтов"
                size="sm"
                className="min-w-36 text-caption"
                value={policy}
                onChange={setPolicy}
                options={POLICIES}
              />
            </label>
            <Button
              size="sm"
              variant="ghost"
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
        )}
      </header>
      {open &&
        (transfers.length === 0 ? (
          <p className="border-t border-border px-(--pad-x) py-1 text-caption text-muted-foreground">
            Очередь пуста. Перетащите файлы между панелями или нажмите F5.
          </p>
        ) : (
          <DataTable
            label="Передачи"
            tableId="files.transfers"
            rows={transfers}
            columns={COLUMNS}
            getRowId={idOf}
            className="min-h-0 flex-1 border-t border-border [--dt-bg:var(--card)]"
          />
        ))}
    </section>
  );
}
