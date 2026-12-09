import { useState } from 'react';
import type { TunnelInput, TunnelProfile, TunnelType } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { describeError, toIpcError } from '../../ipc/errors';
import { Checkbox } from '../../shared/ui/checkbox';
import { useProfiles } from '../../stores/profiles';
import { toast } from '../../stores/toasts';
// ── st4b: tunnel manager (ТЗ §22) ──
import { t } from '../../shared/i18n';
import { useTunnels } from '../../stores/tunnels';
import { portConflict } from './tunnelRouteModel';
// ── end st4b ──

const isLoopback = (h: string) => h === 'localhost' || h === '::1' || /^127\./.test(h);

const isInt = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
const badHost = (h: string) => !h.trim() || /\s/.test(h.trim()) || h.trim().startsWith('-');

/**
 * The core's checks, in Russian and before the round trip (a port above
 * 65535 would not even reach it: the IPC layer rejects the number).
 */
export function validateTunnel(v: TunnelInput): { field: string; text: string } | null {
  if (!v.name.trim()) return { field: 'name', text: 'Укажите название.' };
  if (!v.profileId) return { field: 'profileId', text: 'Выберите SSH-сервер.' };
  const bind = bindError(v);
  if (bind) return bind;
  if (v.kind !== 'dynamic') {
    if (badHost(v.targetHost))
      return { field: 'targetHost', text: 'Укажите адрес цели, например 127.0.0.1.' };
    if (!isInt(v.targetPort, 1, 65535))
      return { field: 'targetPort', text: 'Порт — целое число от 1 до 65535.' };
  }
  return null;
}

/** What is wrong with the listening address, if anything. */
function bindError(v: TunnelInput): { field: string; text: string } | null {
  if (badHost(v.bindHost))
    return { field: 'bindHost', text: 'Адрес без пробелов, например 127.0.0.1.' };
  if (!isInt(v.bindPort, v.kind === 'remote' ? 0 : 1, 65535))
    return {
      field: 'bindPort',
      text:
        v.kind === 'remote'
          ? 'Порт — от 0 (выберет сервер) до 65535.'
          : 'Порт — целое число от 1 до 65535.',
    };
  return null;
}

/** Ports below 1024 need extra rights to listen on (root on the server for `remote`). */
export function privilegedPortHint(kind: TunnelType, port: number): string | null {
  if (!(port > 0 && port < 1024)) return null;
  return kind === 'remote'
    ? 'Порт ниже 1024 сервер откроет только для root'
    : 'Порт ниже 1024 в Linux и macOS требует прав администратора';
}

/** Create or edit a tunnel (opened through `editTunnel`, features/connections/editors). */
export function TunnelDialog({
  open,
  initial,
  onClose,
}: {
  open: boolean;
  initial: TunnelProfile | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      title={initial ? `Туннель «${initial.name}»` : 'Новый туннель'}
      onClose={onClose}
      width={560}
    >
      {open && <TunnelForm key={initial?.id ?? 'new'} initial={initial} onDone={onClose} />}
    </Dialog>
  );
}

function TunnelForm({ initial, onDone }: { initial: TunnelProfile | null; onDone: () => void }) {
  const profiles = useProfiles((s) => s.profiles);
  const [v, setV] = useState<TunnelInput>(
    initial
      ? { ...initial }
      : {
          name: '',
          profileId: profiles[0]?.id ?? '',
          kind: 'local',
          bindHost: '127.0.0.1',
          bindPort: 0,
          targetHost: '127.0.0.1',
          targetPort: 0,
          autoStart: false,
        },
  );
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [portFree, setPortFree] = useState<boolean | null>(null);
  const set = <K extends keyof TunnelInput>(k: K, val: TunnelInput[K]) => {
    setV((o) => ({ ...o, [k]: val }));
    if (k === 'bindPort' || k === 'bindHost') setPortFree(null);
    // An edited field drops its own error (the others stay).
    setError((old) => (old?.field === k ? null : old));
  };
  const fieldError = (f: string) => (error?.field === f ? error.text : null);
  const localListen = v.kind !== 'remote';
  // Fields drawn with their own error line; any other error goes under the form.
  const shown = ['name', 'profileId', 'bindHost', 'bindPort'].concat(
    v.kind !== 'dynamic' ? ['targetHost', 'targetPort'] : [],
  );
  // ── st4b: another saved tunnel on the same port ──
  const tunnels = useTunnels((s) => s.tunnels);
  const clash = portConflict(v, tunnels, initial?.id ?? null);
  // ── end st4b ──

  return (
    <form
      noValidate
      className="grid grid-cols-6 gap-x-3 gap-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const invalid = validateTunnel(v);
        if (invalid) {
          setError(invalid);
          return;
        }
        setError(null);
        setBusy(true);
        try {
          if (initial) await api.tunnelUpdate(initial.id, v);
          else await api.tunnelCreate(v);
          onDone();
        } catch (err) {
          const ipc = toIpcError(err);
          setError({
            field: typeof ipc.details?.field === 'string' ? ipc.details.field : undefined,
            text: describeError(err),
          });
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="col-span-3">
        <Field label="Название" error={fieldError('name')}>
          {(id) => (
            <TextInput
              id={id}
              className="w-full"
              value={v.name}
              onChange={(e) => set('name', e.target.value)}
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field label="SSH-сервер" error={fieldError('profileId')}>
          {(id) => (
            <Choice
              id={id}
              value={v.profileId}
              onChange={(pid) => set('profileId', pid)}
              options={profiles.map((p) => ({ value: p.id, label: p.name }))}
            />
          )}
        </Field>
      </div>
      <div className="col-span-6">
        <Field label="Тип">
          {(id) => (
            <Choice<TunnelType>
              id={id}
              value={v.kind}
              onChange={(k) => set('kind', k)}
              options={[
                { value: 'local', label: 'Local — порт здесь ведёт к адресу, доступному серверу' },
                {
                  value: 'remote',
                  label: 'Remote — порт на сервере ведёт к адресу на этом компьютере',
                },
                { value: 'dynamic', label: 'SOCKS5 — прокси через сервер' },
              ]}
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field
          label={localListen ? 'Слушать (этот компьютер)' : 'Слушать (на сервере)'}
          error={fieldError('bindHost')}
        >
          {(id) => (
            <TextInput
              id={id}
              className="w-full font-mono"
              value={v.bindHost}
              onChange={(e) => set('bindHost', e.target.value)}
            />
          )}
        </Field>
      </div>
      <div className="col-span-3">
        <Field
          label="Порт"
          hint={
            privilegedPortHint(v.kind, v.bindPort) ??
            (v.kind === 'remote'
              ? '0 — выберет сервер'
              : portFree === null
                ? undefined
                : portFree
                  ? 'свободен'
                  : 'занят')
          }
          error={fieldError('bindPort')}
        >
          {(id) => (
            <div className="flex gap-2">
              <TextInput
                id={id}
                type="number"
                className="w-full min-w-0"
                value={v.bindPort}
                onChange={(e) => set('bindPort', Number(e.target.value))}
              />
              {localListen && (
                <Button
                  className="shrink-0"
                  onClick={async () => {
                    // Shown for local listeners only: port 0 is refused here too.
                    const invalid = bindError(v);
                    if (invalid) {
                      setError(invalid);
                      return;
                    }
                    try {
                      setPortFree(await api.tunnelCheckPort(v.bindHost.trim(), v.bindPort));
                    } catch (e) {
                      toast.error(describeError(e));
                    }
                  }}
                >
                  Проверить
                </Button>
              )}
            </div>
          )}
        </Field>
      </div>
      {v.kind !== 'dynamic' && (
        <>
          <div className="col-span-4">
            <Field
              label={
                v.kind === 'local' ? 'Цель (как её видит сервер)' : 'Цель (на этом компьютере)'
              }
              error={fieldError('targetHost')}
            >
              {(id) => (
                <TextInput
                  id={id}
                  className="w-full font-mono"
                  value={v.targetHost}
                  onChange={(e) => set('targetHost', e.target.value)}
                />
              )}
            </Field>
          </div>
          <div className="col-span-2">
            <Field label="Порт цели" error={fieldError('targetPort')}>
              {(id) => (
                <TextInput
                  id={id}
                  type="number"
                  className="w-full"
                  value={v.targetPort}
                  onChange={(e) => set('targetPort', Number(e.target.value))}
                />
              )}
            </Field>
          </div>
        </>
      )}
      {!isLoopback(v.bindHost) && (
        <p
          role="alert"
          className="col-span-6 rounded-xl bg-warning/10 p-3 text-warning-foreground dark:text-foreground text-caption"
        >
          Адрес {v.bindHost} не loopback: туннель будет доступен{' '}
          {localListen
            ? 'другим устройствам в сети'
            : 'с других машин, если сервер это разрешает (GatewayPorts)'}
          .{v.kind === 'dynamic' && ' Открытый SOCKS-прокси без пароля опасен.'}
        </p>
      )}
      {/* ── st4b ── */}
      {clash && (
        <p
          role="alert"
          className="col-span-6 rounded-xl bg-warning/10 p-3 text-caption text-warning-foreground dark:text-foreground"
        >
          {t(v.kind === 'remote' ? 'tun.conflict.remote' : 'tun.conflict.local', {
            port: v.bindPort,
            name: clash.name,
          })}
        </p>
      )}
      {/* ── end st4b ── */}
      <label className="col-span-6 flex items-start gap-2 text-body">
        <Checkbox
          className="mt-0.5"
          checked={v.autoStart}
          onCheckedChange={(c) => set('autoStart', c === true)}
        />
        Запускать вместе с приложением (нужен сохранённый пароль, агент или ключ без парольной
        фразы)
      </label>
      {error && !shown.includes(error.field ?? '') && (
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
