import { ArrowDown, ArrowUp, ChevronRight, Play, RotateCw, X } from 'lucide-react';
import type { ConflictPolicy, TransferInfo } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { transferName } from '../../app/notices';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { cn } from '../../shared/lib/utils';
import { useFiles } from '../../stores/files';
import { toast } from '../../stores/toasts';
import { formatEta, formatSize } from './format';
import { Badge } from '../../shared/ui/badge';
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

const POLICIES: { value: ConflictPolicy; label: string }[] = [
  { value: 'ask', label: 'спрашивать' },
  { value: 'overwrite', label: 'заменять' },
  { value: 'rename', label: 'сохранять обе' },
  { value: 'skip', label: 'пропускать' },
];

/**
 * The SFTP tab's transfer queue: a bottom panel that folds to its header
 * («Передачи (N)») and remembers whether it was open.
 */
export function TransferList({ browserId }: { browserId: string | undefined }) {
  const all = useFiles((s) => s.transfers);
  const transfers = browserId ? Object.values(all).filter((t) => t.browserId === browserId) : [];
  const policy = useFiles((s) => s.policy);
  const open = useFiles((s) => s.transfersOpen);
  const { setPolicy, setTransfersOpen: setOpen } = useFiles.getState();
  const active = transfers.filter((t) => t.state === 'running' || t.state === 'queued');
  const run = (f: () => Promise<unknown>) => f().catch((e) => toast.error(describeError(e)));

  return (
    <section
      aria-label="Очередь передач"
      className={cn(
        'flex shrink-0 flex-col overflow-hidden border-t border-border bg-card',
        open && 'h-48',
      )}
    >
      <header className="flex h-(--bar-height) shrink-0 items-center gap-2 px-2 text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex h-(--control-sm) items-center gap-1 rounded-lg px-1 text-sm font-semibold hover:bg-muted"
        >
          <ChevronRight
            size={16}
            className={cn('text-muted-foreground transition-transform', open && 'rotate-90')}
            aria-hidden
          />
          Передачи ({transfers.length})
        </button>
        {active.length > 0 && <Badge variant="default">активно {active.length}</Badge>}
        {open && (
          <>
            <label className="ml-auto flex items-center gap-2 whitespace-nowrap text-muted-foreground">
              При совпадении имён
              <Choice<ConflictPolicy>
                label="Политика конфликтов"
                size="sm"
                className="min-w-36 text-xs"
                value={policy}
                onChange={setPolicy}
                options={POLICIES}
              />
            </label>
            <Button
              size="sm"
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
      {open && (
        <ul className="min-h-0 flex-1 overflow-auto border-t border-border">
          {transfers.length === 0 && (
            <li className="px-3 py-3 text-center text-xs text-muted-foreground">
              Очередь пуста. Перетащите файлы между панелями или нажмите F5.
            </li>
          )}
          {[...transfers].reverse().map((t) => {
            const name = transferName(t);
            const pct = t.size
              ? Math.min(100, (t.transferred / t.size) * 100)
              : t.state === 'done'
                ? 100
                : 0;
            return (
              <li
                key={t.id}
                className="flex h-(--control-md) items-center gap-2 border-b border-border/60 px-3 text-xs last:border-b-0"
                aria-label={`${name}: ${STATE_LABEL[t.state]}`}
              >
                {t.direction === 'upload' ? (
                  <ArrowUp size={12} className="text-primary" />
                ) : (
                  <ArrowDown size={12} className="text-success" />
                )}
                <span className="w-56 truncate" title={`${t.localPath} ⇄ ${t.remotePath}`}>
                  {name}
                </span>
                <div
                  className="h-2 flex-1 overflow-hidden rounded-lg bg-accent"
                  role="progressbar"
                  aria-valuenow={Math.round(pct)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full ${t.state === 'failed' ? 'bg-destructive' : t.state === 'done' ? 'bg-success' : 'bg-primary'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="w-52 text-right text-muted-foreground tabular-nums">
                  {formatSize(t.transferred)} / {formatSize(t.size)}
                  {t.state === 'running' &&
                    t.bytesPerSec > 0 &&
                    ` · ${formatSize(t.bytesPerSec)}/с`}
                  {t.state === 'running' &&
                    formatEta(t.size - t.transferred, t.bytesPerSec) &&
                    ` · ещё ${formatEta(t.size - t.transferred, t.bytesPerSec)}`}
                </span>
                <span
                  className={`w-24 ${t.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
                  title={t.error ?? undefined}
                >
                  {t.state === 'running' && t.resumedFrom > 0
                    ? 'докачка'
                    : resumable(t)
                      ? 'прервано'
                      : STATE_LABEL[t.state]}
                </span>
                {t.state === 'conflict' && (
                  <>
                    <Button
                      size="sm"
                      onClick={() => run(() => api.transferResolve(t.id, 'overwrite'))}
                    >
                      Заменить
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => run(() => api.transferResolve(t.id, 'rename'))}
                    >
                      Обе
                    </Button>
                    <Button size="sm" onClick={() => run(() => api.transferResolve(t.id, 'skip'))}>
                      Пропустить
                    </Button>
                  </>
                )}
                {(t.state === 'failed' || t.state === 'cancelled') && (
                  <IconButton
                    label={
                      resumable(t)
                        ? `Продолжить ${name} с ${formatSize(t.resumedFrom)}`
                        : `Повторить ${name}`
                    }
                    icon={resumable(t) ? <Play size={16} /> : <RotateCw size={16} />}
                    onClick={() => run(() => api.transferRetry(t.id))}
                  />
                )}
                {!['done', 'skipped', 'failed', 'cancelled'].includes(t.state) && (
                  <IconButton
                    label={`Отменить ${name}`}
                    icon={<X size={16} />}
                    onClick={() => run(() => api.transferCancel(t.id))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
