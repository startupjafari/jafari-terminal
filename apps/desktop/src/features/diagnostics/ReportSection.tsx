import { useEffect, useState } from 'react';
import { FileText, FolderOpen } from 'lucide-react';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openDirectory } from '../../ipc/dialog';
import { describeError } from '../../ipc/errors';
import { toast } from '../../stores/toasts';
import { Row, Section } from '../settings/SettingsView';
import { Checkbox } from '../../shared/ui/checkbox';

/**
 * Diagnostic report (threat model T22): built by the core without secrets;
 * the user sees exactly what will be saved before saving it.
 */
export function ReportSection() {
  const [mask, setMask] = useState(true);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);

  async function build(nextMask = mask) {
    setBusy(true);
    try {
      setText(await api.diagnosticReport({ mask: nextMask }));
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      title="Отчёт диагностики"
      subtitle="Для обращения в поддержку: секреты удаляются всегда"
    >
      <Row
        label="Сборка, состояние сессий и туннелей, хвост журнала"
        hint="Пароли, ключи и токены удаляются всегда"
      >
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-body">
            <Checkbox
              checked={mask}
              onCheckedChange={(c) => {
                setMask(c === true);
                if (text !== null) void build(c === true);
              }}
            />
            Скрыть хосты и имена
          </label>
          <Button icon={<FileText size={16} />} busy={busy} onClick={() => build()}>
            Сформировать
          </Button>
        </div>
      </Row>
      {text !== null && (
        <div className="flex flex-col gap-2 px-4 py-3">
          <pre
            className="max-h-80 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-mono whitespace-pre-wrap"
            data-testid="report-preview"
            data-selectable
          >
            {text}
          </pre>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setExporting(true)}>
              Сохранить в файл…
            </Button>
          </div>
        </div>
      )}
      <Dialog open={exporting} title="Сохранить отчёт" onClose={() => setExporting(false)}>
        {exporting && <ExportForm mask={mask} onDone={() => setExporting(false)} />}
      </Dialog>
    </Section>
  );
}

function ExportForm({ mask, onDone }: { mask: boolean; onDone: () => void }) {
  const [dir, setDir] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    api.localHome().then(
      (h) => setDir((d) => d || h),
      () => {},
    );
  }, []);

  // The native dialog only returns a folder; the core writes the report there.
  async function browse() {
    setPicking(true);
    try {
      const picked = await openDirectory({
        title: 'Папка для отчёта диагностики',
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
          const to = await api.diagnosticReportExport(dir.trim(), { mask });
          toast.info(`Сохранено: ${to}`);
          onDone();
        } catch (err) {
          setError(describeError(err));
        }
      }}
    >
      <Field label="Папка назначения (полный путь)" error={error} hint="Создаётся новый файл .md">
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
        primary={{ label: 'Сохранить', submit: true, disabled: !dir.trim() }}
        cancel={onDone}
      />
    </form>
  );
}
