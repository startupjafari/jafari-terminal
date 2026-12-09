import { useState } from 'react';
import type { ChmodScope } from '@jafari-terminal/shared-types';

import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { formatMode, parseMode } from './format';
import { Checkbox } from '../../shared/ui/checkbox';
import { Choice } from '../../components/Choice';

export function NameDialog({
  open,
  title,
  initial = '',
  submit,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  initial?: string;
  submit: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  return (
    <Dialog open={open} title={title} onClose={onClose} width={420}>
      {open && (
        <NameForm initial={initial} submit={submit} onCancel={onClose} onSubmit={onSubmit} />
      )}
    </Dialog>
  );
}

function NameForm({
  initial,
  submit,
  onCancel,
  onSubmit,
}: {
  initial: string;
  submit: string;
  onCancel: () => void;
  onSubmit: (n: string) => void;
}) {
  const [name, setName] = useState(initial);
  const bad = !name.trim() || /[/\\\0]/.test(name) || name === '.' || name === '..';
  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!bad) onSubmit(name.trim());
      }}
    >
      <Field
        label="Имя"
        error={name && bad ? 'Имя не может содержать / или \\ и не может быть . или ..' : null}
      >
        {(id) => (
          <TextInput
            id={id}
            value={name}
            maxLength={255}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <DialogActions primary={{ label: submit, submit: true, disabled: bad }} cancel={onCancel} />
    </form>
  );
}

const WHO = ['Владелец', 'Группа', 'Остальные'];
const WHAT = ['чтение', 'запись', 'выполнение'];

const SCOPES: { value: ChmodScope; label: string }[] = [
  { value: 'all', label: 'к файлам и папкам' },
  { value: 'files', label: 'только к файлам' },
  { value: 'dirs', label: 'только к папкам' },
];

export function ChmodDialog({
  open,
  name,
  mode,
  isDir = false,
  onClose,
  onSubmit,
}: {
  open: boolean;
  name: string;
  mode: number;
  /** A folder: the mode can also go to what it holds. */
  isDir?: boolean;
  onClose: () => void;
  /** `scope` — apply below the folder too (null: this entry only). */
  onSubmit: (mode: number, scope: ChmodScope | null) => void;
}) {
  return (
    <Dialog open={open} title={`Права: ${name}`} onClose={onClose} width={420}>
      {open && <ChmodForm initial={mode} isDir={isDir} onCancel={onClose} onSubmit={onSubmit} />}
    </Dialog>
  );
}

function ChmodForm({
  initial,
  isDir,
  onCancel,
  onSubmit,
}: {
  initial: number;
  isDir: boolean;
  onCancel: () => void;
  onSubmit: (m: number, scope: ChmodScope | null) => void;
}) {
  const [text, setText] = useState(initial.toString(8).padStart(3, '0'));
  const [recursive, setRecursive] = useState(false);
  const [scope, setScope] = useState<ChmodScope>('dirs');
  const mode = parseMode(text);
  const setBit = (bit: number, on: boolean) => {
    const m = mode ?? 0;
    setText((on ? m | bit : m & ~bit).toString(8).padStart(3, '0'));
  };
  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (mode !== null) onSubmit(mode, isDir && recursive ? scope : null);
      }}
    >
      <Field
        label="Восьмеричный режим или rwxr-xr-x"
        error={mode === null ? 'Например 755 или rwxr-xr-x' : null}
      >
        {(id) => (
          <TextInput
            id={id}
            className="font-mono"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        )}
      </Field>
      <table className="text-body">
        <tbody>
          {WHO.map((who, wi) => (
            <tr key={who}>
              <td className="h-(--h-control) pr-3 text-muted-foreground">{who}</td>
              {WHAT.map((what, i) => {
                const bit = 1 << (8 - (wi * 3 + i));
                return (
                  <td key={what} className="pr-3">
                    <label className="flex items-center gap-1">
                      <Checkbox
                        aria-label={`${who}: ${what}`}
                        checked={mode !== null && (mode & bit) !== 0}
                        onCheckedChange={(c) => setBit(bit, c === true)}
                      />
                      {what}
                    </label>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="font-mono text-caption text-muted-foreground">
        {mode !== null ? formatMode(mode) : '—'}
      </p>
      {isDir && (
        <div className="flex flex-wrap items-center gap-2 text-body">
          <label className="flex items-center gap-2">
            <Checkbox
              aria-label="Применить ко вложенным"
              checked={recursive}
              onCheckedChange={(c) => setRecursive(c === true)}
            />
            Применить ко вложенным
          </label>
          {recursive && (
            <Choice<ChmodScope>
              label="Что менять внутри папки"
              value={scope}
              onChange={setScope}
              options={SCOPES}
            />
          )}
          {recursive && (
            <p className="w-full text-caption text-muted-foreground">
              Символьные ссылки не затрагиваются. Режим 755 для файлов делает их исполняемыми.
            </p>
          )}
        </div>
      )}
      <DialogActions
        primary={{ label: 'Применить', submit: true, disabled: mode === null }}
        cancel={onCancel}
      />
    </form>
  );
}
