import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CompareResult,
  DiffEntry,
  SyncDirection,
  SyncItem,
} from '@jafari-terminal/shared-types';
import { AlertTriangle, ArrowDown, ArrowUp, Loader2, RefreshCw, Trash2 } from 'lucide-react';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog } from '../../components/Dialog';
import { api } from '../../ipc/api';
import { describeError, toIpcError } from '../../ipc/errors';
import { Checkbox } from '../../shared/ui/checkbox';
import { newRequestId, useFiles } from '../../stores/files';
import { toast } from '../../stores/toasts';
import { formatSize } from './format';

/** Allowed time skew between two copies of a file (FAT keeps 2 s). */
const SLACK = 2;

/**
 * The sync plan for a comparison, as the core computes it
 * (`jafari_sftp::ops::plan_sync`): copies of what the target lacks,
 * overwrites of what differs, deletions of the target's extras only with
 * `deleteExtra`; links and file/folder clashes are never touched.
 */
export function planSync(
  diff: CompareResult,
  direction: SyncDirection,
  deleteExtra: boolean,
): SyncItem[] {
  const out: SyncItem[] = [];
  for (const d of diff.entries) {
    const [src, dst] = direction === 'upload' ? [d.left, d.right] : [d.right, d.left];
    if (d.kind === 'typeMismatch') continue;
    if (src && !dst && (src.kind === 'file' || src.kind === 'dir'))
      out.push({ rel: d.rel, op: 'copy', kind: src.kind, size: src.size, targetNewer: false });
    else if (!src && dst && deleteExtra && dst.kind !== 'other')
      out.push({ rel: d.rel, op: 'delete', kind: dst.kind, size: dst.size, targetNewer: false });
    else if (src && dst && d.kind === 'different' && src.kind === 'file')
      out.push({
        rel: d.rel,
        op: 'overwrite',
        kind: src.kind,
        size: src.size,
        targetNewer:
          src.modified != null && dst.modified != null && dst.modified > src.modified + SLACK,
      });
  }
  return out;
}

const KIND_LABEL: Record<DiffEntry['kind'], string> = {
  onlyLeft: 'только здесь',
  onlyRight: 'только на сервере',
  different: 'различается',
  typeMismatch: 'файл ↔ папка',
};

const OP_LABEL: Record<SyncItem['op'], string> = {
  copy: 'копировать',
  overwrite: 'заменить',
  delete: 'удалить',
};

/**
 * Compares the SFTP tab's two current folders (recursively, by name, size and
 * time) and syncs one way after a preview: every planned action is listed
 * and can be unticked; deleting the target's extras is off by default and
 * asks once more before it runs.
 */
export function CompareDialog({
  open,
  tabId,
  onClose,
}: {
  open: boolean;
  tabId: string;
  onClose: () => void;
}) {
  const view = useFiles((s) => s.views[tabId]);
  const browserId = view?.browser?.id ?? null;
  const localRoot = view?.local.path ?? '';
  const remoteRoot = view?.remote.path ?? '';
  const [running, setRunning] = useState<string | null>(null);
  const [diff, setDiff] = useState<CompareResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [direction, setDirection] = useState<SyncDirection>('upload');
  const [deleteExtra, setDeleteExtra] = useState(false);
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [applying, setApplying] = useState(false);
  // The request a result belongs to (set with `running`, read in callbacks).
  const runningRef = useRef<string | null>(null);

  const compare = async () => {
    if (!browserId) return;
    const id = newRequestId();
    runningRef.current = id;
    setRunning(id);
    setError(null);
    setDiff(null);
    setUnchecked(new Set());
    try {
      const r = await api.filesCompare(
        id,
        browserId,
        localRoot,
        remoteRoot,
        useFiles.getState().showHidden,
      );
      if (runningRef.current === id) setDiff(r);
    } catch (e) {
      if (runningRef.current === id && toIpcError(e).code !== 'sftp.cancelled')
        setError(describeError(e));
    } finally {
      if (runningRef.current === id) runningRef.current = null;
      setRunning((cur) => (cur === id ? null : cur));
    }
  };

  // Compare on open (from the next task: the dialog's first frame shows the
  // spinner, not a cascade of renders); stop one still running on close.
  useEffect(() => {
    if (open) {
      const timer = setTimeout(() => void compare(), 0);
      return () => clearTimeout(timer);
    }
    if (runningRef.current) void api.filesCancel(runningRef.current).catch(() => {});
    runningRef.current = null;
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const plan = useMemo(
    () => (diff ? planSync(diff, direction, deleteExtra) : []),
    [diff, direction, deleteExtra],
  );
  const chosen = plan.filter((i) => !unchecked.has(`${i.op}:${i.rel}`));
  const deletes = chosen.filter((i) => i.op === 'delete');
  const newerOverwrites = chosen.filter((i) => i.targetNewer);
  const bytes = chosen.filter((i) => i.op !== 'delete').reduce((a, i) => a + i.size, 0);
  const clashes = diff?.entries.filter((d) => d.kind === 'typeMismatch') ?? [];

  const apply = async () => {
    if (!browserId || chosen.length === 0) return;
    if (deletes.length > 0) {
      const target = direction === 'upload' ? 'на сервере' : 'на этом компьютере';
      const ok = await confirmDestructive({
        title: `Удалить ${deletes.length} объект(ов) ${target}?`,
        message: [
          deletes
            .slice(0, 8)
            .map((d) => d.rel)
            .join('\n'),
          deletes.length > 8 ? `…и ещё ${deletes.length - 8}` : '',
          'Папки удаляются со всем содержимым. Действие необратимо.',
        ]
          .filter(Boolean)
          .join('\n'),
        action: 'Удалить и синхронизировать',
      }).catch(() => false);
      if (!ok) return;
    }
    setApplying(true);
    try {
      const report = await api.filesSync(
        browserId,
        localRoot,
        remoteRoot,
        direction,
        chosen,
        useFiles.getState().policy,
        deletes.length > 0,
      );
      for (const t of report.queued)
        if (!useFiles.getState().transfers[t.id]) useFiles.getState().applyTransfer(t);
      const side = direction === 'upload' ? 'remote' : 'local';
      if (report.deleted > 0) void useFiles.getState().refresh(tabId, side);
      if (report.errors.length > 0)
        toast.error(
          `Не всё удалось запустить (${report.errors.length}):\n${report.errors.slice(0, 3).join('\n')}`,
        );
      else
        toast.success(
          `Синхронизация: в очереди ${report.queued.length}${report.deleted ? `, удалено ${report.deleted}` : ''}`,
        );
      onClose();
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setApplying(false);
    }
  };

  const toggle = (key: string, on: boolean) =>
    setUnchecked((s) => {
      const next = new Set(s);
      if (on) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <Dialog
      open={open}
      title="Сравнение и синхронизация папок"
      description={`${localRoot}  ⇄  ${remoteRoot}`}
      onClose={onClose}
      width={900}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Choice<SyncDirection>
            label="Направление"
            size="sm"
            value={direction}
            onChange={setDirection}
            options={[
              { value: 'upload', label: 'С компьютера на сервер' },
              { value: 'download', label: 'С сервера на компьютер' },
            ]}
          />
          <label className="flex items-center gap-2">
            <Checkbox
              aria-label="Удалять лишнее в папке назначения"
              checked={deleteExtra}
              onCheckedChange={(c) => setDeleteExtra(c === true)}
            />
            Удалять лишнее в папке назначения
          </label>
          <Button
            size="sm"
            className="ml-auto"
            icon={<RefreshCw size={16} />}
            disabled={!!running || !browserId}
            onClick={() => void compare()}
          >
            Сравнить заново
          </Button>
        </div>

        <div className="h-80 overflow-auto rounded-lg border border-border">
          {running ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 size={16} className="animate-spin" /> Сравнение…
              <Button
                size="sm"
                onClick={() => {
                  void api.filesCancel(running).catch(() => {});
                  setRunning(null);
                }}
              >
                Остановить
              </Button>
            </div>
          ) : error ? (
            <p role="alert" className="p-4 text-sm text-destructive">
              {error}
            </p>
          ) : !diff ? null : plan.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              {diff.entries.length === 0
                ? 'Папки совпадают.'
                : 'В этом направлении копировать нечего.'}
            </p>
          ) : (
            <ul aria-label="План синхронизации" className="divide-y divide-border/60 text-sm">
              {plan.map((i) => {
                const key = `${i.op}:${i.rel}`;
                return (
                  <li key={key} className="flex h-(--control-md) items-center gap-2 px-3">
                    <Checkbox
                      aria-label={`${OP_LABEL[i.op]} ${i.rel}`}
                      checked={!unchecked.has(key)}
                      onCheckedChange={(c) => toggle(key, c === true)}
                    />
                    {i.op === 'delete' ? (
                      <Trash2 size={16} className="shrink-0 text-destructive" />
                    ) : direction === 'upload' ? (
                      <ArrowUp size={16} className="shrink-0 text-primary" />
                    ) : (
                      <ArrowDown size={16} className="shrink-0 text-success" />
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={i.rel}>
                      {i.rel}
                      {i.kind === 'dir' ? '/' : ''}
                    </span>
                    {i.targetNewer && (
                      <span className="flex items-center gap-1 text-xs text-warning">
                        <AlertTriangle size={12} /> в назначении новее
                      </span>
                    )}
                    <span
                      className={`w-24 text-xs ${i.op === 'delete' ? 'text-destructive' : 'text-muted-foreground'}`}
                    >
                      {OP_LABEL[i.op]}
                    </span>
                    <span className="w-20 text-right text-xs text-muted-foreground tabular-nums">
                      {i.kind === 'file' ? formatSize(i.size) : ''}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {diff && (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground" aria-live="polite">
            <span>
              Различий: {diff.entries.length} · совпадает: {diff.same}
              {diff.truncated && ' · сравнение прервано на пределе — сузьте папки'}
              {diff.skipped.length > 0 && ` · без доступа: ${diff.skipped.length}`}
            </span>
            {clashes.length > 0 && (
              <span className="text-warning">
                Не синхронизируется (файл с одной стороны, папка с другой):{' '}
                {clashes
                  .slice(0, 3)
                  .map((c) => `${c.rel} (${KIND_LABEL[c.kind]})`)
                  .join(', ')}
                {clashes.length > 3 && ` и ещё ${clashes.length - 3}`}
              </span>
            )}
            {newerOverwrites.length > 0 && (
              <span className="text-warning">
                {newerOverwrites.length} файл(ов) в назначении новее источника — они будут заменены
                более старыми. Снимите отметку, если это не нужно.
              </span>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted-foreground">
            {chosen.length > 0 &&
              `Выбрано: ${chosen.length}${bytes ? ` · ${formatSize(bytes)}` : ''}${deletes.length ? ` · удалений: ${deletes.length}` : ''}`}
          </span>
          <Button onClick={onClose}>Закрыть</Button>
          <Button
            variant={deletes.length > 0 ? 'danger' : 'primary'}
            busy={applying}
            disabled={!diff || chosen.length === 0 || !!running}
            onClick={() => void apply()}
          >
            Синхронизировать
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
