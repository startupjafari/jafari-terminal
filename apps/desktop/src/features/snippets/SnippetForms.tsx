import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Snippet, SnippetInput } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openFile, saveFile } from '../../ipc/dialog';
import { describeError, toIpcError } from '../../ipc/errors';
import { Checkbox } from '../../shared/ui/checkbox';
import { Textarea } from '../../shared/ui/textarea';
import { toast } from '../../stores/toasts';
import { toInput } from './manage';
import { parseVars } from './vars';

/** Create or edit a snippet (inside a `Dialog`). */
export function SnippetForm({
  initial,
  categories,
  onDone,
}: {
  initial: Snippet | null;
  categories: string[];
  onDone: () => void;
}) {
  const [v, setV] = useState<SnippetInput>(
    initial
      ? toInput(initial)
      : { name: '', description: '', command: '', category: '', tags: [], favorite: false },
  );
  const [tags, setTags] = useState(v.tags.join(' '));
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const vars = parseVars(v.command);
  const fe = (f: string) => (error?.field === f ? error.text : null);
  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const input = { ...v, tags: tags.split(/[\s,]+/).filter(Boolean) };
        try {
          if (initial) await api.snippetUpdate(initial.id, input);
          else await api.snippetCreate(input);
          onDone();
        } catch (err) {
          const ipc = toIpcError(err);
          setError({
            field: typeof ipc.details?.field === 'string' ? ipc.details.field : undefined,
            text: describeError(err),
          });
        }
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Название" error={fe('name')}>
          {(id) => (
            <TextInput
              id={id}
              value={v.name}
              onChange={(e) => setV({ ...v, name: e.target.value })}
            />
          )}
        </Field>
        <Field label="Категория" error={fe('category')}>
          {(id) => (
            <>
              <TextInput
                id={id}
                list={`${id}-cats`}
                value={v.category}
                onChange={(e) => setV({ ...v, category: e.target.value })}
              />
              <datalist id={`${id}-cats`}>
                {categories.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      </div>
      <Field
        label="Команда"
        error={fe('command')}
        hint={
          vars.length
            ? `Переменные: ${vars.map((x) => x.name).join(', ')}`
            : 'Переменные: {{имя}} или {{имя:по умолчанию}}'
        }
      >
        {(id) => (
          <Textarea
            id={id}
            rows={4}
            spellCheck={false}
            value={v.command}
            onChange={(e) => setV({ ...v, command: e.target.value })}
            className="font-mono text-mono"
          />
        )}
      </Field>
      <Field label="Описание" error={fe('description')}>
        {(id) => (
          <TextInput
            id={id}
            value={v.description}
            onChange={(e) => setV({ ...v, description: e.target.value })}
          />
        )}
      </Field>
      <Field label="Теги (через пробел)" error={fe('tags')}>
        {(id) => <TextInput id={id} value={tags} onChange={(e) => setTags(e.target.value)} />}
      </Field>
      <label className="flex items-center gap-2 text-body">
        <Checkbox
          checked={v.favorite}
          onCheckedChange={(c) => setV({ ...v, favorite: c === true })}
        />
        В избранное
      </label>
      {error && !error.field && (
        <p role="alert" className="text-caption text-destructive">
          {error.text}
        </p>
      )}
      <DialogActions
        primary={{ label: initial ? 'Сохранить' : 'Создать', submit: true }}
        cancel={onDone}
      />
    </form>
  );
}

const SNIPPET_FILES = [{ name: 'Сниппеты Jafari Terminal (JSON)', extensions: ['json'] }];

/** Import or export through a file path; «Выбрать…» opens the native file dialog. */
export function TransferForm({ mode, onDone }: { mode: 'import' | 'export'; onDone: () => void }) {
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    api.localHome().then(
      (home) => setPath((p) => p || `${home.replace(/[\\/]$/, '')}/jafari-terminal-snippets.json`),
      () => {},
    );
  }, []);

  // The native dialog only returns a path; the core reads or writes the file.
  async function browse() {
    setPicking(true);
    try {
      const opts = { defaultPath: path.trim(), filters: SNIPPET_FILES };
      const picked =
        mode === 'import'
          ? await openFile({ ...opts, title: 'Импорт сниппетов' })
          : await saveFile({ ...opts, title: 'Экспорт сниппетов' });
      if (picked) {
        setPath(picked);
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
        setError(null);
        try {
          const n =
            mode === 'import'
              ? await api.snippetsImport(path.trim())
              : await api.snippetsExport(path.trim());
          toast.info(
            mode === 'import' ? `Импортировано сниппетов: ${n}` : `Экспортировано сниппетов: ${n}`,
          );
          onDone();
        } catch (err) {
          setError(describeError(err));
        }
      }}
    >
      <Field
        label="Файл (полный путь)"
        error={error}
        hint={
          mode === 'export'
            ? 'JSON; существующий файл не перезаписывается'
            : 'JSON, созданный экспортом Jafari Terminal; все записи проверяются, при ошибке не добавляется ничего'
        }
      >
        {(id) => (
          <div className="flex gap-2">
            <TextInput
              id={id}
              className="min-w-0 flex-1 font-mono"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <Button
              icon={<FolderOpen size={16} />}
              busy={picking}
              title={mode === 'import' ? 'Выбрать файл для импорта' : 'Выбрать, куда сохранить'}
              onClick={() => void browse()}
            >
              Выбрать…
            </Button>
          </div>
        )}
      </Field>
      <DialogActions
        primary={{
          label: mode === 'import' ? 'Импортировать' : 'Экспортировать',
          submit: true,
          disabled: !path.trim(),
        }}
        cancel={onDone}
      />
    </form>
  );
}
