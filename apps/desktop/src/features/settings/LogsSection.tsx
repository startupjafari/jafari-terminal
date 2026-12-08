import { useCallback, useEffect, useState } from 'react';
import { Download, FileText, FolderOpen, Info, RefreshCw, Trash2 } from 'lucide-react';
import type { LogFileInfo, SessionLogSettings } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { confirmDestructive } from '../../app/confirm';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openDirectory } from '../../ipc/dialog';
import { describeError } from '../../ipc/errors';
import { toast } from '../../stores/toasts';
import { EmptyState } from '../../shared/ui/empty-state';
import { formatSize, formatTime } from '../files/format';
import { plural } from '../metrics/format';
import { GroupBlock, Row, Section } from './SettingsView';
import { NumberInput, Toggle } from './controls';

const fail = (e: unknown) => toast.error(describeError(e));

export function LogsSection({
  value,
  onChange,
}: {
  value: SessionLogSettings;
  onChange: (patch: Partial<SessionLogSettings>) => void;
}) {
  const [files, setFiles] = useState<LogFileInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const refresh = useCallback(() => api.sessionLogs().then(setFiles, fail), []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // «Обновить» shows that it is working; the first load has the empty list's place.
  const reload = () => {
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  };
  async function removeLog(name: string) {
    try {
      const yes = await confirmDestructive({
        title: `Удалить лог «${name}»?`,
        message: 'Файл будет удалён без корзины.',
        action: 'Удалить',
      });
      if (yes) await api.sessionLogDelete(name).then(refresh);
    } catch (e) {
      fail(e);
    }
  }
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
        <GroupBlock className="flex items-start gap-2 text-[13px] text-muted-foreground">
          <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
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
          <span className="w-9 text-sm text-muted-foreground">МиБ</span>
        </Row>
        <Row id="keepFiles" label="Хранить файлов на сессию" hint="1–100; самые старые удаляются">
          <NumberInput
            label="Хранить файлов"
            value={value.keepFiles}
            min={1}
            max={100}
            onCommit={(keepFiles) => onChange({ keepFiles })}
          />
          <span className="w-9 text-sm text-muted-foreground">шт.</span>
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
          <Button size="sm" icon={<RefreshCw size={14} />} busy={loading} onClick={reload}>
            Обновить
          </Button>
        }
      >
        <div data-setting="logFiles" className="transition-colors data-[found]:bg-primary/10">
          {files === null ? null : files.length === 0 ? (
            <EmptyState
              icon={<FileText size={20} />}
              title="Журналов пока нет"
              description="Запись включается в меню вкладки, палитрой команд или для всех новых сессий выше."
              className="m-3 p-6"
            />
          ) : (
            <>
              <div
                aria-hidden
                className="flex h-9 items-center gap-3 border-b border-border bg-muted/40 px-4 text-xs font-medium text-muted-foreground"
              >
                <span className="min-w-0 flex-1">Файл</span>
                <span className="w-20 text-right @max-[560px]/content:hidden">Размер</span>
                <span className="w-36 @max-[560px]/content:hidden">Изменён</span>
                <span className="w-[4.5rem]" />
              </div>
              {/* No scroll of its own: the pane is the one scroll container. */}
              <ul aria-label="Файлы логов" className="flex flex-col divide-y divide-border">
                {files.map((f) => (
                  <li
                    key={f.name}
                    aria-label={f.name}
                    className="flex min-h-(--h-lg) items-center gap-3 px-4 py-1 text-sm transition-colors hover:bg-muted/50"
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-mono text-[13px]" title={f.name}>
                        {f.name}
                      </span>
                      {/* Narrow: size and date under the name instead of their columns. */}
                      <span className="hidden text-xs text-muted-foreground tabular-nums @max-[560px]/content:block">
                        {formatSize(f.size)} · {formatTime(f.modified) || '—'}
                      </span>
                    </span>
                    <span className="w-20 shrink-0 text-right text-[13px] text-muted-foreground tabular-nums @max-[560px]/content:hidden">
                      {formatSize(f.size)}
                    </span>
                    <span className="w-36 shrink-0 text-[13px] text-muted-foreground tabular-nums @max-[560px]/content:hidden">
                      {formatTime(f.modified) || '—'}
                    </span>
                    <span className="flex w-[4.5rem] shrink-0 justify-end gap-1">
                      <IconButton
                        label={`Экспортировать ${f.name}`}
                        icon={<Download size={16} />}
                        onClick={() => setExporting(f.name)}
                      />
                      <IconButton
                        label={`Удалить ${f.name}`}
                        icon={<Trash2 size={16} />}
                        className="hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => void removeLog(f.name)}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </>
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
      <p className="font-mono text-xs break-all text-muted-foreground">{name}</p>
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
