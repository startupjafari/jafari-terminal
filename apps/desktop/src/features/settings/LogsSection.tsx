import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, FileText, FolderOpen, Info, RefreshCw, Trash2 } from 'lucide-react';
import type { LogFileInfo, SessionLogSettings } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import type { CtxItem } from '../../app/contextMenu';
import { Button, IconButton } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openDirectory } from '../../ipc/dialog';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { toast } from '../../stores/toasts';
import { formatSize, formatTime } from '../files/format';
import { plural } from '../metrics/format';
import { GroupBlock, Row, Section } from './SettingsView';
import { ErrorNote, NumberInput, Toggle } from './controls';
import { problemDetail, reportProblem } from './saveStatus';

/** Name of a log file: its row id, typeahead and title. */
const logName = (f: LogFileInfo) => f.name;
const NEWEST_FIRST = { column: 'modified', direction: 'desc' } as const;

/**
 * The log files' columns: the name takes the free width; size and date
 * start shown, the header's menu can hide them in a narrow window.
 */
function logColumns(
  onExport: (name: string) => void,
  onDelete: (files: LogFileInfo[]) => void,
): DataTableColumn<LogFileInfo>[] {
  return [
    {
      id: 'name',
      header: 'Файл',
      width: 240,
      minWidth: 120,
      grow: true,
      selectable: true,
      className: 'font-mono text-mono',
      sortValue: logName,
      cellTitle: logName,
      cell: logName,
    },
    {
      id: 'size',
      header: 'Размер',
      width: 90,
      align: 'end',
      optional: true,
      descFirst: true,
      className: 'text-muted-foreground',
      sortValue: (f) => f.size,
      cell: (f) => formatSize(f.size),
    },
    {
      id: 'modified',
      header: 'Изменён',
      width: 150,
      optional: true,
      descFirst: true,
      className: 'text-muted-foreground tabular-nums',
      sortValue: (f) => f.modified ?? 0,
      cell: (f) => formatTime(f.modified) || '—',
    },
    {
      id: 'actions',
      header: '',
      width: 72,
      align: 'end',
      resizable: false,
      cell: (f) => (
        // The row menu and Delete do the same; the grid stays one Tab stop.
        <span className="flex justify-end gap-1">
          <IconButton
            label={`Экспортировать ${f.name}`}
            icon={<Download className="size-(--icon)" />}
            tabIndex={-1}
            onClick={() => onExport(f.name)}
          />
          <IconButton
            label={`Удалить ${f.name}`}
            icon={<Trash2 className="size-(--icon)" />}
            tabIndex={-1}
            className="hover:bg-destructive/10 hover:text-destructive"
            onClick={() => onDelete([f])}
          />
        </span>
      ),
    },
  ];
}

export function LogsSection({
  value,
  onChange,
}: {
  value: SessionLogSettings;
  onChange: (patch: Partial<SessionLogSettings>) => void;
}) {
  const [files, setFiles] = useState<LogFileInfo[] | null>(null);
  // The list could not be read: said in place of the list, details one click away.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const refresh = useCallback(
    () =>
      api.sessionLogs().then(
        (list) => {
          setFiles(list);
          setLoadError(null);
        },
        (e: unknown) => setLoadError(problemDetail(e)),
      ),
    [],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // «Обновить» shows that it is working; the first load has the empty list's place.
  const reload = () => {
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  };
  const removeLogs = useCallback(
    async (list: LogFileInfo[]) => {
      if (list.length === 0) return;
      try {
        const yes = await confirmDestructive({
          title:
            list.length === 1
              ? `Удалить лог «${list[0]!.name}»?`
              : `Удалить логи (${list.length})?`,
          message:
            list.length === 1
              ? 'Файл будет удалён без корзины.'
              : 'Файлы будут удалены без корзины.',
          action: 'Удалить',
        });
        if (!yes) return;
        for (const f of list) await api.sessionLogDelete(f.name);
      } catch (e) {
        reportProblem(t('settings.logs.deleteFailed'))(e);
      }
      await refresh();
    },
    [refresh],
  );
  const columns = useMemo(() => logColumns(setExporting, (l) => void removeLogs(l)), [removeLogs]);
  const menu = useCallback(
    (rows: LogFileInfo[]): CtxItem[] => {
      const one = rows.length === 1 ? rows[0] : undefined;
      return [
        one && { label: 'Экспортировать…', action: () => setExporting(one.name) },
        'separator',
        rows.length > 0 && {
          label: rows.length > 1 ? `Удалить логи (${rows.length})` : 'Удалить лог',
          action: () => removeLogs(rows),
        },
      ];
    },
    [removeLogs],
  );
  const total = (files ?? []).reduce((sum, f) => sum + f.size, 0);
  return (
    <>
      <Section
        title="Запись сессий"
        subtitle="Запись вывода терминала в файл — только по вашему выбору"
      >
        <Toggle
          id="autoLog"
          label="Записывать все новые сессии"
          hint="По умолчанию выключено; для одной вкладки запись включается в её меню или палитрой команд"
          checked={value.autoLog}
          onChange={(autoLog) => onChange({ autoLog })}
        />
        <Toggle
          id="stripAnsi"
          label="Убирать цвета и управляющие последовательности"
          hint="Читаемый текст вместо сырых ANSI-кодов"
          checked={value.stripAnsi}
          onChange={(stripAnsi) => onChange({ stripAnsi })}
        />
        <GroupBlock className="flex items-start gap-2 text-caption text-muted-foreground">
          <Info aria-hidden className="size-(--icon) shrink-0" />
          <p>
            Пишется только вывод сессии, не ввод с клавиатуры. Если команда сама печатает секрет, он
            попадёт в журнал.
          </p>
        </GroupBlock>
      </Section>

      <Section title="Хранение" subtitle="Сколько места журналы занимают на диске">
        <Row
          id="maxFileMib"
          label="Максимальный размер файла"
          hint="1–1024 МиБ; затем начинается новый файл"
        >
          <NumberInput
            label="Максимальный размер файла"
            value={value.maxFileMib}
            min={1}
            max={1024}
            onCommit={(maxFileMib) => onChange({ maxFileMib })}
          />
          <span className="w-9 text-body text-muted-foreground">МиБ</span>
        </Row>
        <Row id="keepFiles" label="Хранить файлов на сессию" hint="1–100; самые старые удаляются">
          <NumberInput
            label="Хранить файлов"
            value={value.keepFiles}
            min={1}
            max={100}
            onCommit={(keepFiles) => onChange({ keepFiles })}
          />
          <span className="w-9 text-body text-muted-foreground">шт.</span>
        </Row>
      </Section>

      <Section
        title="Файлы журналов"
        subtitle={
          files && files.length > 0
            ? `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')} · ${formatSize(total)}`
            : 'Записанные журналы сессий, новые сверху'
        }
        actions={
          <Button icon={<RefreshCw className="size-(--icon)" />} busy={loading} onClick={reload}>
            Обновить
          </Button>
        }
      >
        <div data-setting="logFiles" className="transition-colors data-[found]:bg-primary/10">
          {loadError && files === null ? (
            <GroupBlock className="flex flex-wrap items-start justify-between gap-3">
              <div role="alert" className="min-w-0 flex-1 text-body">
                <ErrorNote
                  tone="destructive"
                  message={t('settings.logs.loadFailed')}
                  detail={loadError}
                />
              </div>
              <Button busy={loading} onClick={reload}>
                {t('settings.logs.retry')}
              </Button>
            </GroupBlock>
          ) : files !== null && files.length === 0 ? (
            <EmptyState
              icon={<FileText className="size-5" />}
              title="Журналов пока нет"
              description="Запись включается в меню вкладки, палитрой команд или для всех новых сессий выше."
              className="m-3 p-6"
            />
          ) : (
            // As high as its rows (header + files), up to 320 px: a few files
            // show no second scroll bar inside the pane's own. The first load is the
            // table's own skeleton (its columns) in the same place, a few rows high.
            <div
              className="flex max-h-80 min-h-0 flex-col overflow-hidden"
              style={{
                height: `calc(var(--table-row-height) * ${(files?.length ?? 3) + 1} + 1px)`,
              }}
            >
              <DataTable
                label="Файлы логов"
                tableId="settings-session-logs"
                rows={files ?? []}
                loading={files === null}
                columns={columns}
                getRowId={logName}
                defaultSort={NEWEST_FIRST}
                typeahead={logName}
                onActivate={(rows) => rows.length === 1 && setExporting(rows[0]!.name)}
                onDelete={(rows) => void removeLogs(rows)}
                contextMenu={menu}
              />
            </div>
          )}
        </div>
      </Section>
      <Dialog open={exporting !== null} title="Экспорт лога" onClose={() => setExporting(null)}>
        {exporting && <ExportForm name={exporting} onDone={() => setExporting(null)} />}
      </Dialog>
    </>
  );
}

function ExportForm({ name, onDone }: { name: string; onDone: () => void }) {
  const [dir, setDir] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    api.localHome().then(
      (h) => setDir((d) => d || h),
      () => {},
    );
  }, []);

  // The native dialog only returns a folder; the core copies the log there.
  async function browse() {
    setPicking(true);
    try {
      const picked = await openDirectory({
        title: 'Папка для копии лога',
        defaultPath: dir.trim(),
      });
      if (picked) {
        setDir(picked);
        setError(null);
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPicking(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const to = await api.sessionLogExport(name, dir.trim());
          toast.info(`Сохранено: ${to}`);
          onDone();
        } catch (err) {
          setError(describeError(err));
        }
      }}
    >
      <p className="font-mono text-mono break-all text-muted-foreground">{name}</p>
      <Field
        label="Папка назначения (полный путь)"
        error={error}
        hint="Существующий файл не перезаписывается"
      >
        {(id) => (
          <div className="flex gap-2">
            <TextInput
              id={id}
              className="min-w-0 flex-1 font-mono"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
            />
            <Button
              icon={<FolderOpen size={16} />}
              busy={picking}
              title="Выбрать папку"
              onClick={() => void browse()}
            >
              Выбрать…
            </Button>
          </div>
        )}
      </Field>
      <DialogActions
        primary={{ label: 'Сохранить копию', submit: true, disabled: !dir.trim() }}
        cancel={onDone}
      />
    </form>
  );
}
