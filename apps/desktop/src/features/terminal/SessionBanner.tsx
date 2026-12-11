import { useEffect, useRef, useState } from 'react';
import { KeyRound, RotateCw, ShieldAlert, ShieldQuestion, Unplug } from 'lucide-react';
import type { ErrorPayload, SessionInfo } from '@jafari-terminal/shared-types';

import { Button, Spinner } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { api, type Credentials } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { openAuxWindow } from '../../app/auxWindows';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { VaultDialog } from '../security/VaultDialog';
import { getTerm } from './registry';
import { Checkbox } from '../../shared/ui/checkbox';
import { t } from '../../shared/i18n';
import { describeTeamError } from '../team/errors';

type Prompt = 'hostkey' | 'password' | 'passphrase' | 'vault' | null;

function promptFor(code: string): Prompt {
  switch (code) {
    case 'ssh.hostkey_unknown':
      return 'hostkey';
    case 'ssh.password_required':
    case 'ssh.auth_failed':
      return 'password';
    case 'ssh.passphrase_required':
    case 'ssh.wrong_passphrase':
      return 'passphrase';
    case 'secrets.vault_locked':
      return 'vault';
    default:
      return null;
  }
}

/** The fingerprint saved in known hosts, from a `ssh.hostkey_changed` error. */
function expectedFingerprint(error: ErrorPayload): string | null {
  const v = (error.details as { verification?: { expectedFingerprint?: unknown } } | null)
    ?.verification;
  return typeof v?.expectedFingerprint === 'string' ? v.expectedFingerprint : null;
}

/** State line + the dialog the error calls for, for one SSH tab. */
export function SessionBanner({ session: info }: { session: SessionInfo }) {
  const { reconnect } = useSessions();
  const [prompt, setPromptState] = useState<Prompt>(null);
  const setPrompt = (p: Prompt) => {
    setPromptState(p);
    // Closing a dialog gives the keyboard back to the terminal.
    if (p === null) setTimeout(() => getTerm(info.id)?.term.focus(), 0);
  };
  const shown = useRef<ErrorPayload | null>(null);
  const error = info.error;
  const kind = info.kind.type === 'ssh' ? info.kind : null;
  // A team server (docs/teams/CLIENT_IPC.md): the core asks the person nothing —
  // no password, and never «trust this host key?» (THREAT_MODEL T9).
  const team = !!kind?.teamServerId;

  // Open the matching dialog once per new error.
  useEffect(() => {
    if (error && error !== shown.current) {
      shown.current = error;
      setPromptState(team ? null : promptFor(error.code));
    }
  }, [error, team]);

  if (!kind || info.state === 'connected' || info.state === 'closing') return null;
  const viaJump = error?.details?.viaJump === true;
  const hop = viaJump
    ? `jump host ${String(error?.details?.username)}@${String(error?.details?.host)}`
    : `${kind.username}@${kind.host}`;

  let icon = (
    <span className="flex text-primary">
      <Spinner />
    </span>
  );
  let text = '';
  let tone = 'border-border bg-card';
  let actions: React.ReactNode = null;
  let alert = false;
  if (info.state === 'connecting')
    text = `Подключение к ${kind.username}@${kind.host}:${kind.port}…`;
  else if (info.state === 'reconnecting') {
    text = 'Связь потеряна — переподключение…';
    tone = 'border-warning/40 bg-warning/10';
  } else if (info.state === 'disconnected') {
    icon = <Unplug size={16} className="text-muted-foreground" />;
    text = `Сессия завершена${info.exit ? ` (код ${info.exit.code})` : ''}.`;
    actions = (
      <Button icon={<RotateCw size={16} />} onClick={() => void reconnect(info.id)}>
        Переподключить
      </Button>
    );
  } else if (info.state === 'error' && error && team) {
    // The host did not prove it belongs to the space: blocked, with the reason and
    // no way to trust it by hand. Any other failure can be tried again.
    const untrusted = error.code === 'ssh.team_host_untrusted';
    alert = untrusted;
    icon = <ShieldAlert size={16} className={untrusted ? 'text-destructive' : 'text-warning'} />;
    tone = untrusted
      ? 'border-destructive/50 bg-destructive/10'
      : 'border-warning/40 bg-warning/10';
    text = describeTeamError(error, true) ?? describeError(error);
    actions = untrusted ? (
      <span className="max-w-1/2 text-caption text-muted-foreground">
        {t('team.host.untrustedHint')}
      </span>
    ) : (
      <Button icon={<RotateCw size={16} />} onClick={() => void reconnect(info.id)}>
        Повторить
      </Button>
    );
  } else if (info.state === 'error' && error) {
    const p = promptFor(error.code);
    const changed = error.code === 'ssh.hostkey_changed';
    icon = changed ? (
      <ShieldAlert size={16} className="text-destructive" />
    ) : (
      <ShieldQuestion size={16} className="text-warning" />
    );
    tone = changed ? 'border-destructive/50 bg-destructive/10' : 'border-warning/40 bg-warning/10';
    text = `${viaJump ? 'Jump host: ' : ''}${describeError(error)}`;
    actions = changed ? (
      <>
        <span className="flex min-w-0 flex-col font-mono text-caption" data-selectable>
          {expectedFingerprint(error) && <span>сохранён {expectedFingerprint(error)}</span>}
          <span>получен {String(error.details?.fingerprint)}</span>
        </span>
        <Button
          icon={<ShieldAlert size={16} />}
          onClick={() => void openAuxWindow('settings', 'security')}
        >
          Известные хосты
        </Button>
      </>
    ) : p ? (
      <Button variant="primary" icon={<KeyRound size={16} />} onClick={() => setPrompt(p)}>
        {p === 'hostkey' ? 'Проверить ключ' : p === 'vault' ? 'Разблокировать' : 'Ввести'}
      </Button>
    ) : (
      <Button icon={<RotateCw size={16} />} onClick={() => void reconnect(info.id)}>
        Повторить
      </Button>
    );
  }

  return (
    <>
      <div
        role={alert ? 'alert' : 'status'}
        data-team-untrusted={alert || undefined}
        className={`flex min-h-(--h-toolbar) shrink-0 items-center gap-2 border-b px-(--pad-x) py-1 text-body ${tone}`}
      >
        {icon}
        <span className="min-w-0 flex-1">{text}</span>
        {actions}
      </div>
      {error && !team && (
        <>
          <HostKeyDialog
            open={prompt === 'hostkey'}
            error={error}
            onClose={() => setPrompt(null)}
            onTrusted={() => {
              setPrompt(null);
              void reconnect(info.id);
            }}
          />
          <CredentialDialog
            open={prompt === 'password' || prompt === 'passphrase'}
            kind={prompt === 'passphrase' ? 'passphrase' : 'password'}
            who={hop}
            failed={error.code === 'ssh.auth_failed' || error.code === 'ssh.wrong_passphrase'}
            onClose={() => setPrompt(null)}
            onSubmit={(secret, save) => {
              setPrompt(null);
              const creds: Credentials =
                prompt === 'passphrase'
                  ? viaJump
                    ? { jumpPassphrase: secret }
                    : { passphrase: secret }
                  : viaJump
                    ? { jumpPassword: secret, savePassword: save }
                    : { password: secret, savePassword: save };
              void reconnect(info.id, creds);
            }}
          />
          <VaultDialog
            open={prompt === 'vault'}
            mode="unlock"
            onClose={() => setPrompt(null)}
            onDone={() => {
              setPrompt(null);
              void reconnect(info.id);
            }}
          />
        </>
      )}
    </>
  );
}

export function HostKeyDialog({
  open,
  error,
  onClose,
  onTrusted,
}: {
  open: boolean;
  error: ErrorPayload;
  onClose: () => void;
  onTrusted: () => void;
}) {
  const d = error.details ?? {};
  const verification = d.verification as
    { verdict?: string; knownFingerprints?: string[] } | undefined;
  const otherAlgo = verification?.verdict === 'unknownAlgorithm';
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      title={otherAlgo ? 'Новый тип ключа сервера' : 'Неизвестный сервер'}
      onClose={onClose}
      width={560}
      footer={
        <DialogActions
          primary={{
            label: 'Доверять и подключиться',
            busy,
            // Opens by itself while the person may still be typing: a stray
            // Enter must not trust a key nobody has compared.
            isDefault: false,
            onClick: async () => {
              setBusy(true);
              try {
                await api.knownHostTrust(String(d.token));
                onTrusted();
              } catch (e) {
                toast.error(describeError(e));
                onClose();
              } finally {
                setBusy(false);
              }
            },
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-4 text-body">
        <p className="flex gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
            <ShieldAlert size={16} />
          </span>
          <span>
            Подлинность сервера{' '}
            <b className="font-mono">
              {String(d.host)}:{String(d.port)}
            </b>
            {d.viaJump === true && ' (jump host)'} ещё не подтверждена. Сверьте отпечаток с выводом
            <code className="mx-1 rounded-sm bg-muted px-1 font-mono text-caption">
              ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub
            </code>
            на сервере.
          </span>
        </p>
        {otherAlgo && (
          <p className="rounded-lg bg-warning/10 p-3 text-caption text-warning-foreground dark:text-foreground">
            Для этого хоста уже сохранён ключ другого типа (
            {verification?.knownFingerprints?.join(', ')}). Сервер предъявил новый алгоритм —
            убедитесь, что это ожидаемо.
          </p>
        )}
        <dl className="grid grid-cols-[--spacing(24)_1fr] items-baseline gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-3">
          <dt className="text-caption text-muted-foreground">Алгоритм</dt>
          <dd className="font-mono text-body">{String(d.algorithm)}</dd>
          <dt className="text-caption text-muted-foreground">Отпечаток</dt>
          <dd className="font-mono text-body font-medium break-all" data-selectable>
            {String(d.fingerprint)}
          </dd>
        </dl>
      </div>
    </Dialog>
  );
}

export function CredentialDialog({
  open,
  kind,
  who,
  failed,
  onClose,
  onSubmit,
}: {
  open: boolean;
  kind: 'password' | 'passphrase';
  who: string;
  failed: boolean;
  onClose: () => void;
  onSubmit: (secret: string, save: boolean) => void;
}) {
  const secrets = useProfiles((s) => s.secrets);
  const [value, setValue] = useState('');
  const [save, setSave] = useState(false);
  useEffect(() => {
    if (open)
      useProfiles
        .getState()
        .loadSecrets()
        .catch(() => {});
  }, [open]);
  const canSave = kind === 'password' && secrets?.active != null;
  return (
    <Dialog
      open={open}
      title={kind === 'password' ? `Пароль для ${who}` : 'Парольная фраза ключа'}
      onClose={onClose}
      width={440}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const secret = value;
          setValue('');
          onSubmit(secret, canSave && save);
        }}
      >
        {failed && (
          <p role="alert" className="text-caption text-destructive">
            {kind === 'password'
              ? 'Неверный пароль — попробуйте снова.'
              : 'Неверная парольная фраза.'}
          </p>
        )}
        <Field label={kind === 'password' ? 'Пароль' : 'Парольная фраза'}>
          {(id) => (
            <TextInput
              id={id}
              type="password"
              autoFocus
              autoComplete="off"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </Field>
        {kind === 'password' && (
          <label
            className={`flex items-center gap-2 text-body ${canSave ? '' : 'text-muted-foreground/70'}`}
          >
            <Checkbox
              disabled={!canSave}
              checked={canSave && save}
              onCheckedChange={(c) => setSave(c === true)}
            />
            Сохранить пароль
            {!canSave && (
              <span className="text-caption">
                — нет доступного хранилища (Настройки → Хранилище паролей)
              </span>
            )}
          </label>
        )}
        <DialogActions
          className="pt-1"
          primary={{ label: 'Подключиться', submit: true, disabled: !value }}
          cancel={onClose}
        />
      </form>
    </Dialog>
  );
}
