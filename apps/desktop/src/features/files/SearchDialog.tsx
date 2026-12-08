import { useEffect, useRef, useState } from 'react';
import type { FileEntry, SearchResult } from '@jafari-terminal/shared-types';
import { File, Folder, Link2, Loader2, Search, X } from 'lucide-react';

import { Button } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Dialog } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { describeError, toIpcError } from '../../ipc/errors';
import { Checkbox } from '../../shared/ui/checkbox';
import { newRequestId, parentPath, useFiles, type Side } from '../../stores/files';
import { formatSize, formatTime } from './format';

/** Where a match is, relative to the folder searched. */
export function relativeDir(side: Side, root: string, path: string): string {
  const dir = parentPath(side, path);
  if (dir === root) return '.';
  const base = root.replace(/[\\/]+$/, '');
  return dir.startsWith(base) ? dir.slice(base.length + 1) || '.' : dir;
}

function Icon({ e }: { e: FileEntry }) {
  if (e.kind === 'dir')
    return <Folder size={16} className="shrink-0 fill-primary/15 text-primary" />;
  if (e.kind === 'symlink') return <Link2 size={16} className="shrink-0 text-warning" />;
  return <File size={16} className="shrink-0 text-muted-foreground" />;
}

/**
 * Finds files by name under the panel's folder (and below): `*.conf`,
 * `nginx?.yml`, or any part of a name. Runs in the core with a limit and
 * a cancel; Enter (or a double click) on a match shows it in the panel.
 */
export function SearchDialog({
  open,
  side,
  browserId,
  root,
  onClose,
  onReveal,
  onEdit,
}: {
  open: boolean;
  side: Side;
  /** The SFTP browser (remote side). */
  browserId: string | null;
  root: string;
  onClose: () => void;
  /** Show the entry in the panel: its folder, with the cursor on it. */
  onReveal: (entry: FileEntry) => void;
  onEdit: (entry: FileEntry) => void;
}) {
  const [pattern, setPattern] = useState('');
  const [hidden, setHidden] = useState(() => useFiles.getState().showHidden);
  const [running, setRunning] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [focused, setFocused] = useState<string | null>(null);
  // The request a result belongs to (set with `running`, read in callbacks).
  const runningRef = useRef<string | null>(null);

  // A search still running when the dialog closes is stopped.
  useEffect(() => {
    if (open) return;
    const id = runningRef.current;
    if (id) void api.filesCancel(id).catch(() => {});
  }, [open]);

  const start = async () => {
    if (!pattern.trim() || running) return;
    const id = newRequestId();
    runningRef.current = id;
    setRunning(id);
    setError(null);
    setResult(null);
    try {
      const r = await api.filesSearch(
        id,
        side,
        side === 'remote' ? browserId : null,
        root,
        pattern,
        hidden,
      );
      if (runningRef.current === id) {
        setResult(r);
        setFocused(r.matches[0]?.path ?? null);
      }
    } catch (e) {
      if (runningRef.current === id && toIpcError(e).code !== 'sftp.cancelled')
        setError(describeError(e));
    } finally {
      if (runningRef.current === id) runningRef.current = null;
      setRunning((cur) => (cur === id ? null : cur));
    }
  };

  const stop = () => {
    if (running) void api.filesCancel(running).catch(() => {});
    runningRef.current = null;
    setRunning(null);
  };

  const columns: DataTableColumn<FileEntry>[] = [
    {
      id: 'name',
      header: 'Имя',
      width: 220,
      grow: true,
      selectable: true,
      sortValue: (e) => e.name,
      cell: (e) => (
        <span className="flex min-w-0 items-center gap-2">
          <Icon e={e} />
          <span className="truncate">{e.name}</span>
        </span>
      ),
    },
    {
      id: 'dir',
      header: 'Папка',
      width: 260,
      className: 'font-mono text-xs text-muted-foreground',
      sortValue: (e) => relativeDir(side, root, e.path),
      cellTitle: (e) => e.path,
      cell: (e) => relativeDir(side, root, e.path),
    },
    {
      id: 'size',
      header: 'Размер',
      width: 84,
      align: 'end',
      className: 'text-xs text-muted-foreground tabular-nums',
      sortValue: (e) => (e.kind === 'file' ? e.size : null),
      cell: (e) => (e.kind === 'file' ? formatSize(e.size) : ''),
    },
    {
      id: 'modified',
      header: 'Изменён',
      width: 128,
      className: 'text-xs text-muted-foreground tabular-nums',
      sortValue: (e) => e.modified,
      cell: (e) => formatTime(e.modified),
    },
  ];

  const matches = result?.matches ?? [];
  return (
    <Dialog open={open} title="Поиск файлов" description={root} onClose={onClose} width={860}>
      <form
        noValidate
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field
              label="Имя или маска"
              hint="*.conf, access?.log или часть имени; регистр не важен"
            >
              {(id) => (
                <TextInput
                  id={id}
                  value={pattern}
                  maxLength={255}
                  onChange={(e) => setPattern(e.target.value)}
                  className="font-mono"
                />
              )}
            </Field>
          </div>
          {running ? (
            <Button icon={<X size={16} />} onClick={stop} className="mb-5">
              Остановить
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              icon={<Search size={16} />}
              disabled={!pattern.trim()}
              className="mb-5"
            >
              Найти
            </Button>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            aria-label="Искать в скрытых"
            checked={hidden}
            onCheckedChange={(c) => setHidden(c === true)}
          />
          Искать и в скрытых (имена с точкой)
        </label>
      </form>
      <div className="mt-3 flex h-80 flex-col overflow-hidden rounded-lg border border-border">
        <DataTable
          label="Найденные файлы"
          tableId="files-search"
          className="flex-1"
          rows={matches}
          columns={columns}
          getRowId={(e) => e.path}
          selected={selected}
          focused={focused}
          onSelectionChange={(s, f) => {
            setSelected(s);
            setFocused(f);
          }}
          onActivate={(rows) => rows[0] && onReveal(rows[0])}
          contextMenu={(rows) => {
            const e = rows[0];
            if (!e) return [];
            return [
              { label: 'Показать в панели', action: () => onReveal(e) },
              e.kind === 'file' && { label: 'Редактировать…', action: () => onEdit(e) },
            ];
          }}
          empty={
            <div className="flex h-full items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              {running ? (
                <>
                  <Loader2 size={16} className="animate-spin" /> Поиск…
                </>
              ) : error ? (
                <span role="alert" className="text-destructive">
                  {error}
                </span>
              ) : result ? (
                'Ничего не найдено'
              ) : (
                'Введите имя или маску и нажмите «Найти»'
              )}
            </div>
          }
        />
      </div>
      <p className="mt-2 text-xs text-muted-foreground" aria-live="polite">
        {result &&
          `Найдено: ${matches.length}${result.truncated ? ' (достигнут предел — уточните маску)' : ''} · просмотрено папок: ${result.scannedDirs}${result.skipped.length ? ` · без доступа: ${result.skipped.length}` : ''}`}
      </p>
    </Dialog>
  );
}
