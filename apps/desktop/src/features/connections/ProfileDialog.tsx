import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Environment, SshProfile, SshProfileInput } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { openFile } from '../../ipc/dialog';
import { describeError, toIpcError } from '../../ipc/errors';
import { useGroups } from '../../stores/groups';
import { defaultProfileInput, toInput, useProfiles } from '../../stores/profiles';
import { Choice } from '../../components/Choice';
import { t } from '../../shared/i18n';
import { ENVIRONMENTS, environmentLabel } from '../server/environment';
import { Checkbox } from '../../shared/ui/checkbox';

type FieldError = { field: string; text: string };

const isInt = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

/** A key path the core accepts: absolute on this OS (`~/` is expanded before saving). */
const absolutePath = (p: string) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);

/**
 * The checks the core makes, in Russian and before the round trip: a port
 * outside 1–65535 would not even reach it (the IPC layer rejects the number).
 */
export function validateProfile(v: SshProfileInput): FieldError | null {
  const host = v.host.trim();
  if (!host) return { field: 'host', text: 'Укажите адрес сервера.' };
  if (/\s/.test(host) || host.startsWith('-'))
    return { field: 'host', text: 'Адрес — имя хоста или IP, без пробелов и не с «-».' };
  if (!isInt(v.port, 1, 65535)) return { field: 'port', text: 'Порт — целое число от 1 до 65535.' };
  const user = v.username.trim();
  if (!user) return { field: 'username', text: 'Укажите пользователя.' };
  if (/\s/.test(user) || user.startsWith('-') || user.length > 64)
    return { field: 'username', text: 'До 64 символов, без пробелов и не с «-».' };
  if (v.authMethod === 'key') {
    const key = v.keyPath.trim();
    if (!key) return { field: 'keyPath', text: 'Укажите файл приватного ключа.' };
    if (!absolutePath(key) && !/^~[\\/]/.test(key))
      return { field: 'keyPath', text: 'Нужен полный путь к файлу ключа.' };
  }
  if (!isInt(v.keepaliveSecs, 0, 3600))
    return { field: 'keepaliveSecs', text: 'От 0 до 3600 секунд.' };
  if (!isInt(v.connectTimeoutSecs, 1, 300))
    return { field: 'connectTimeoutSecs', text: 'От 1 до 300 секунд.' };
  return null;
}

/** `~/.ssh/id` → `/home/me/.ssh/id`: the core stores absolute paths only. */
async function expandHome(path: string): Promise<string> {
  const p = path.trim();
  if (!/^~[\\/]/.test(p)) return p;
  const home = await api.localHome().catch(() => null);
  return home ? `${home.replace(/[\\/]+$/, '')}${p.slice(1)}` : p;
}

export function ProfileDialog({
  open,
  initial,
  defaultGroupId = null,
  prefill = null,
  onClose,
}: {
  open: boolean;
  initial: SshProfile | null;
  /** The group a new server starts in. */
  defaultGroupId?: string | null;
  /** Fields a new server starts with (quick connect on Домой). */
  prefill?: Partial<SshProfileInput> | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      title={initial ? `Сервер «${initial.name}»` : 'Новый сервер'}
      onClose={onClose}
      width={620}
    >
      {open && (
        <ProfileForm
          key={initial?.id ?? 'new'}
          initial={initial}
          defaultGroupId={defaultGroupId}
          prefill={prefill}
          onDone={onClose}
        />
      )}
    </Dialog>
  );
}

function ProfileForm({
  initial,
  defaultGroupId,
  prefill,
  onDone,
}: {
  initial: SshProfile | null;
  defaultGroupId: string | null;
  prefill: Partial<SshProfileInput> | null;
  onDone: () => void;
}) {
  const groups = useGroups((s) => s.groups);
  const profiles = useProfiles((s) => s.profiles);
  const { create, update } = useProfiles();
  const [v, setV] = useState<SshProfileInput>(
    initial
      ? toInput(initial)
      : { ...defaultProfileInput(), groupId: defaultGroupId, ...(prefill ?? {}) },
  );
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const set = <K extends keyof SshProfileInput>(k: K, value: SshProfileInput[K]) => {
    setV((old) => ({ ...old, [k]: value }));
    // An edited field drops its own error (the others stay).
    setError((old) => (old?.field === k ? null : old));
  };
  // One hop: a jump host must itself connect directly.
  const jumpCandidates = profiles.filter((p) => p.id !== initial?.id && !p.jumpProfileId);
  const fieldError = (f: string) => (error?.field === f ? error.text : null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const invalid = validateProfile(v);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const input = {
        ...v,
        name: v.name.trim() || v.host.trim(),
        keyPath: v.authMethod === 'key' ? await expandHome(v.keyPath) : v.keyPath,
      };
      if (initial) await update(initial.id, input);
      else await create(input);
      onDone();
    } catch (err) {
      const ipc = toIpcError(err);
      const field = typeof ipc.details?.field === 'string' ? ipc.details.field : undefined;
      setError({ field, text: describeError(err) });
    } finally {
      setBusy(false);
    }
  }

  // Only the path is stored; the key is read by the core when connecting.
  async function browseKey() {
    setPicking(true);
    try {
      let defaultPath = v.keyPath.trim();
      if (!defaultPath) {
        const home = await api.localHome().catch(() => null);
        if (home) defaultPath = `${home.replace(/[\\/]+$/, '')}/.ssh`;
      }
      const picked = await openFile({ title: 'Приватный ключ SSH', defaultPath });
      if (picked) {
        set('keyPath', picked);
        setError((old) => (old?.field === 'keyPath' ? null : old));
      }
    } catch (err) {
      setError({ field: 'keyPath', text: describeError(err) });
    } finally {
      setPicking(false);
    }
  }

  return (
    <form noValidate onSubmit={submit} className="grid grid-cols-6 gap-x-3 gap-y-4">
      <div className="col-span-6">
        <Field label="Название" hint="Пусто — будет использован адрес" error={fieldError('name')}>
          {(id) => (
            <TextInput
              id={id}
              autoFocus
              value={v.name}
              onChange={(e) => set('name', e.target.value)}
            />
          )}
        </Field>
      </div>
      <div className="col-span-4">
        <Field label="Хост" error={fieldError('host')}>
          {(id) => (
            <TextInput
              id={id}
              required
              value={v.host}
              placeholder="server.example.com или 10.0.0.5"
              onChange={(e) => set('host', e.target.value)}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <div className="col-span-2">
        <Field label="Порт" error={fieldError('port')}>
          {(id) => (
            <TextInput
              id={id}
              type="number"
              min={1}
              max={65535}
              value={v.port}
              onChange={(e) => set('port', Number(e.target.value))}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field label="Пользователь" error={fieldError('username')}>
          {(id) => (
            <TextInput
              id={id}
              required
              value={v.username}
              onChange={(e) => set('username', e.target.value)}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field label="Группа">
          {(id) => (
            <Choice
              id={id}
              value={v.groupId ?? ''}
              onChange={(g) => set('groupId', g || null)}
              options={[
                { value: '', label: 'Без группы' },
                ...groups.map((g) => ({ value: g.id, label: g.name })),
              ]}
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field label="Аутентификация">
          {(id) => (
            <Choice<SshProfileInput['authMethod']>
              id={id}
              value={v.authMethod}
              onChange={(m) => set('authMethod', m)}
              options={[
                { value: 'password', label: 'Пароль' },
                { value: 'key', label: 'Файл ключа' },
                { value: 'agent', label: 'ssh-agent' },
              ]}
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field label="Jump host" hint="Подключение через промежуточный сервер">
          {(id) => (
            <Choice
              id={id}
              value={v.jumpProfileId ?? ''}
              onChange={(j) => set('jumpProfileId', j || null)}
              options={[
                { value: '', label: 'Напрямую' },
                ...jumpCandidates.map((p) => ({
                  value: p.id,
                  label: `${p.name} (${p.username}@${p.host})`,
                })),
              ]}
            />
          )}
        </Field>
      </div>
      <div className="col-span-6">
        <Field label={t('env.field')} hint={t('env.fieldHint')}>
          {(id) => (
            <Choice<Environment>
              id={id}
              value={v.environment}
              onChange={(e) => set('environment', e)}
              options={ENVIRONMENTS.map((e) => ({ value: e, label: environmentLabel(e) }))}
            />
          )}
        </Field>
      </div>
      {v.authMethod === 'key' && (
        <div className="col-span-6">
          <Field
            label="Путь к приватному ключу"
            hint="Полный путь (можно ~/…); парольная фраза спрашивается при подключении и не сохраняется"
            error={fieldError('keyPath')}
          >
            {(id) => (
              <div className="flex gap-2">
                <TextInput
                  id={id}
                  value={v.keyPath}
                  placeholder="/home/user/.ssh/id_ed25519"
                  onChange={(e) => set('keyPath', e.target.value)}
                  className="min-w-0 flex-1 font-mono"
                />
                <Button
                  icon={<FolderOpen className="size-(--icon)" />}
                  busy={picking}
                  title="Выбрать файл ключа"
                  onClick={() => void browseKey()}
                >
                  Выбрать…
                </Button>
              </div>
            )}
          </Field>
        </div>
      )}
      <div className="col-span-2">
        <Field label="Keep-alive, с" hint="0 — выключен" error={fieldError('keepaliveSecs')}>
          {(id) => (
            <TextInput
              id={id}
              type="number"
              min={0}
              max={3600}
              value={v.keepaliveSecs}
              onChange={(e) => set('keepaliveSecs', Number(e.target.value))}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <div className="col-span-2">
        <Field label="Таймаут, с" error={fieldError('connectTimeoutSecs')}>
          {(id) => (
            <TextInput
              id={id}
              type="number"
              min={1}
              max={300}
              value={v.connectTimeoutSecs}
              onChange={(e) => set('connectTimeoutSecs', Number(e.target.value))}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <div className="col-span-2">
        <Field label="TERM" error={fieldError('termType')}>
          {(id) => (
            <TextInput
              id={id}
              value={v.termType}
              onChange={(e) => set('termType', e.target.value)}
              className="w-full"
            />
          )}
        </Field>
      </div>
      <label className="col-span-6 flex items-center gap-2 text-body">
        <Checkbox
          checked={v.autoReconnect}
          onCheckedChange={(c) => set('autoReconnect', c === true)}
        />
        Переподключаться автоматически при обрыве связи
      </label>
      {error &&
        ![
          'name',
          'host',
          'port',
          'username',
          'keyPath',
          'keepaliveSecs',
          'connectTimeoutSecs',
          'termType',
        ].includes(error.field ?? '') && (
          <p role="alert" className="col-span-6 text-caption text-destructive">
            {error.text}
          </p>
        )}
      <DialogActions
        className="col-span-6 pt-1"
        primary={{ label: initial ? 'Сохранить' : 'Создать', submit: true, busy }}
        cancel={onDone}
      />
    </form>
  );
}
