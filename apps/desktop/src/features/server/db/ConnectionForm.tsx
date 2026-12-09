import { useState, type FormEvent } from 'react';
import type { DbConnection, DbEngine } from '@jafari-terminal/shared-types';

import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { t, type MessageKey } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import { toast } from '../../../stores/toasts';
import { dbApi } from './api';
import { describeDbError } from './errors';
// ── s7a: links ──
import type { DbConnectionDraft } from '../navigate';
// ── end s7a ──

export const ENGINES: { value: DbEngine; label: string; tools: string[]; port: number | null }[] = [
  { value: 'postgres', label: 'PostgreSQL', tools: ['psql'], port: 5432 },
  { value: 'mysql', label: 'MySQL', tools: ['mysql', 'mariadb'], port: 3306 },
  { value: 'mariadb', label: 'MariaDB', tools: ['mariadb', 'mysql'], port: 3306 },
  { value: 'redis', label: 'Redis', tools: ['redis-cli'], port: 6379 },
  { value: 'mongo', label: 'MongoDB', tools: ['mongosh'], port: 27017 },
  { value: 'sqlite', label: 'SQLite', tools: ['sqlite3'], port: null },
];

export function engineLabel(e: DbEngine): string {
  return ENGINES.find((x) => x.value === e)?.label ?? e;
}

/**
 * New or edited connection. Host and port are as the server sees them (the
 * client runs there); the password goes to the secret store, never to the
 * connection list. A new connection on a production server starts read-only
 * (ТЗ §21).
 */
export function ConnectionForm({
  sessionId,
  existing,
  // ── s7a: links ──
  draft,
  // ── end s7a ──
  readOnlyDefault,
  tools,
  onSaved,
  onClose,
}: {
  sessionId: string;
  existing: DbConnection | null;
  // ── s7a: links ──
  /** Values for a new connection from a link (nothing saved until «Сохранить»). */
  draft?: DbConnectionDraft;
  // ── end s7a ──
  readOnlyDefault: boolean;
  /** Clients found on the server (capabilities). */
  tools: string[];
  onSaved: (c: DbConnection) => void;
  onClose: () => void;
}) {
  const [engine, setEngine] = useState<DbEngine>(existing?.engine ?? draft?.engine ?? 'postgres');
  const [name, setName] = useState(existing?.name ?? draft?.name ?? '');
  const [host, setHost] = useState(existing?.host ?? draft?.host ?? '127.0.0.1');
  const [port, setPort] = useState(
    existing?.port ? String(existing.port) : draft?.port ? String(draft.port) : '',
  );
  const [user, setUser] = useState(existing?.user ?? draft?.user ?? '');
  const [database, setDatabase] = useState(existing?.database ?? draft?.database ?? '');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [readOnly, setReadOnly] = useState(existing?.readOnly ?? readOnlyDefault);
  const [busy, setBusy] = useState(false);

  const def = ENGINES.find((e) => e.value === engine)!;
  const missing = !def.tools.some((x) => tools.includes(x));
  const sqlite = engine === 'sqlite';
  const portNum = port.trim() === '' ? null : Number(port);
  const portBad =
    portNum !== null && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (portBad) return;
    setBusy(true);
    try {
      const saved = await dbApi.save(sessionId, existing?.id ?? null, {
        name: name.trim() || `${def.label} ${host || 'localhost'}`,
        engine,
        host: sqlite ? '' : host.trim(),
        port: sqlite ? null : portNum,
        user: sqlite ? '' : user.trim(),
        database: database.trim(),
        readOnly,
        // '' forgets the stored password, null keeps it.
        password: clearPassword ? '' : password || null,
      });
      toast.success(t('db.saved'));
      onSaved(saved);
    } catch (err) {
      toast.error(describeDbError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      width={520}
      title={existing ? t('db.editConnection') : t('db.newConnection')}
      description={t('db.connectionHint')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('db.save'),
            submit: true,
            form: 'db-connection',
            busy,
            disabled: portBad,
          }}
          cancel={onClose}
        />
      }
    >
      <form id="db-connection" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        {/* Short fields in pairs: the dialog stays short enough for a 700 px window. */}
        <div className="grid grid-cols-2 items-start gap-2">
          <Field
            label={t('db.engine')}
            error={missing ? t('db.clientMissing', { tool: def.tools[0] ?? '' }) : null}
          >
            {(id) => (
              <Choice
                id={id}
                value={engine}
                onChange={setEngine}
                options={ENGINES.map((x) => ({ value: x.value, label: x.label }))}
              />
            )}
          </Field>
          <Field label={t('db.name')}>
            {(id) => (
              <TextInput
                id={id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={def.label}
              />
            )}
          </Field>
        </div>
        {!sqlite && (
          <div className="flex gap-2">
            <Field label={t('db.host')} hint={t('db.hostHint')} className="flex-1">
              {(id) => (
                <TextInput
                  id={id}
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  spellCheck={false}
                />
              )}
            </Field>
            <Field label={t('db.port')} error={portBad ? t('db.portBad') : null} className="w-28">
              {(id) => (
                <TextInput
                  id={id}
                  inputMode="numeric"
                  value={port}
                  placeholder={def.port ? String(def.port) : ''}
                  onChange={(e) => setPort(e.target.value)}
                />
              )}
            </Field>
          </div>
        )}
        <div className={sqlite ? 'contents' : 'grid grid-cols-2 items-start gap-2'}>
          {!sqlite && (
            <Field label={t('db.user')}>
              {(id) => (
                <TextInput
                  id={id}
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
              )}
            </Field>
          )}
          <Field label={t(`db.database.${engine}` as MessageKey)}>
            {(id) => (
              <TextInput
                id={id}
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
                placeholder={sqlite ? '/var/lib/app/data.db' : engine === 'redis' ? '0' : ''}
                spellCheck={false}
              />
            )}
          </Field>
        </div>
        {!sqlite && (
          <Field
            label={t('db.password')}
            hint={existing?.hasPassword ? t('db.passwordKeep') : t('db.passwordHint')}
          >
            {(id) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="new-password"
                value={password}
                disabled={clearPassword}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
        )}
        {existing?.hasPassword && !sqlite && (
          <label className="flex items-center gap-2 text-body">
            <Checkbox
              checked={clearPassword}
              onCheckedChange={(v) => setClearPassword(v === true)}
            />
            {t('db.forgetPassword')}
          </label>
        )}
        <label className="flex items-start gap-2 text-body">
          <Checkbox
            checked={readOnly}
            onCheckedChange={(v) => setReadOnly(v === true)}
            className="mt-0.5"
          />
          <span>
            {t('db.readOnly')}
            <span className="block text-caption text-muted-foreground">{t('db.readOnlyHint')}</span>
          </span>
        </label>
      </form>
    </Dialog>
  );
}
