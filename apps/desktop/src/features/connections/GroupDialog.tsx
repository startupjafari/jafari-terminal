import { useState } from 'react';
import type { ConnectionGroup, GroupInput } from '@jafari-terminal/shared-types';

import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { GROUP_ICONS, GroupIcon } from '../../components/GroupIcon';
import { describeError, toIpcError } from '../../ipc/errors';

export const GROUP_COLORS = [
  '#ef4444',
  '#f59e0b',
  '#34d399',
  '#22d3ee',
  '#38bdf8',
  '#6366f1',
  '#a78bfa',
  '#f472b6',
  '#cbd5e1',
];

export function GroupDialog({
  open,
  initial,
  onClose,
  onSubmit,
}: {
  open: boolean;
  initial?: ConnectionGroup | null;
  onClose: () => void;
  onSubmit: (input: GroupInput) => Promise<unknown>;
}) {
  return (
    <Dialog
      open={open}
      title={initial ? 'Изменить группу' : 'Новая группа'}
      onClose={onClose}
      width={500}
    >
      {open && (
        <GroupForm
          key={initial?.id ?? 'new'}
          initial={initial}
          onCancel={onClose}
          onSubmit={onSubmit}
        />
      )}
    </Dialog>
  );
}

function GroupForm({
  initial,
  onCancel,
  onSubmit,
}: {
  initial?: ConnectionGroup | null;
  onCancel: () => void;
  onSubmit: (input: GroupInput) => Promise<unknown>;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [color, setColor] = useState(initial?.color ?? GROUP_COLORS[4]!);
  const [icon, setIcon] = useState(initial?.icon ?? 'server');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ name, description, color, icon });
      onCancel();
    } catch (err) {
      const ipc = toIpcError(err);
      const field = typeof ipc.details?.field === 'string' ? ipc.details.field : undefined;
      setError({
        field: field ?? (ipc.code === 'conflict' ? 'name' : undefined),
        text: describeError(err),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      <Field label="Название" error={error?.field === 'name' ? error.text : null}>
        {(id) => (
          <TextInput
            id={id}
            autoFocus
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Например, Staging"
          />
        )}
      </Field>
      <Field label="Описание" hint="Необязательно">
        {(id) => (
          <TextInput
            id={id}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        )}
      </Field>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-caption font-medium text-muted-foreground">Цвет</legend>
        <div className="flex flex-wrap gap-2">
          {GROUP_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Цвет ${c}`}
              aria-pressed={color === c}
              onClick={() => setColor(c)}
              className={`size-(--h-xs) rounded-full border-2 ${color === c ? 'border-foreground' : 'border-transparent'}`}
              style={{ background: c }}
            />
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-caption font-medium text-muted-foreground">Значок</legend>
        <div className="flex flex-wrap gap-2">
          {Object.keys(GROUP_ICONS).map((key) => (
            <button
              key={key}
              type="button"
              aria-label={`Значок ${key}`}
              aria-pressed={icon === key}
              onClick={() => setIcon(key)}
              className={`flex size-(--h-md) items-center justify-center rounded-lg border ${
                icon === key ? 'border-primary bg-primary/10' : 'border-border hover:border-input'
              }`}
            >
              <GroupIcon icon={key} color={icon === key ? color : 'currentColor'} />
            </button>
          ))}
        </div>
      </fieldset>
      {error && error.field !== 'name' && (
        <p role="alert" className="text-caption text-destructive">
          {error.text}
        </p>
      )}
      <DialogActions
        className="pt-1"
        primary={{ label: initial ? 'Сохранить' : 'Создать', submit: true, busy }}
        cancel={onCancel}
      />
    </form>
  );
}
