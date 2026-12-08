import { useMemo, useState } from 'react';
import { FilePlus2, LockOpen, Trash2 } from 'lucide-react';
import type { KeystoreEntryType, Keystore, KeystoreType } from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { certsApi } from './api';
import { CertDetails } from './CertDetails';
import { CertTable, fitTableHeight, type CertRow } from './CertTable';
import type { CertsCtx } from './context';
import { isAbsPath, isSystemTrustStore } from './model';
import { useLatest } from './useLatest';

const ENTRY_TYPE: Record<KeystoreEntryType, MessageKey> = {
  privateKey: 'certs.entry.privateKey',
  trustedCert: 'certs.entry.trustedCert',
  secretKey: 'certs.entry.secretKey',
  unknown: 'certs.entry.unknown',
};

const STATE: Record<Exclude<Keystore['state'], 'ok'>, MessageKey> = {
  wrongPassword: 'certs.store.wrongPassword',
  noTool: 'certs.store.noTool',
  denied: 'certs.state.denied',
  error: 'certs.store.error',
};

/** Alias validation as the core does it (letters, digits, `._-` and spaces). */
export function aliasOk(alias: string): boolean {
  return (
    alias.trim().length > 0 &&
    alias.length <= 128 &&
    !alias.startsWith('-') &&
    /^[\p{L}\p{N}._\- ]+$/u.test(alias)
  );
}

function ImportDialog({
  ctx,
  path,
  password,
  onDone,
  onClose,
}: {
  ctx: CertsCtx;
  path: string;
  password: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const [alias, setAlias] = useState('');
  const [cert, setCert] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = aliasOk(alias) && isAbsPath(cert.trim()) && password.length > 0;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await runConfirmed((confirmed) =>
        certsApi.keystoreImport(
          ctx.sessionId,
          path,
          alias,
          cert.trim(),
          password,
          ctx.sudo,
          confirmed,
        ),
      );
      if (done !== null) {
        toast.success(t('certs.store.imported', { alias }));
        onDone();
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      width={500}
      title={t('certs.store.importTitle')}
      description={path}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('certs.store.import'),
            onClick: () => void submit(),
            disabled: !valid,
            busy,
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t('certs.store.alias')}>
          {(id) => <TextInput id={id} value={alias} onChange={(e) => setAlias(e.target.value)} />}
        </Field>
        <Field label={t('certs.store.certPath')} hint={t('certs.store.certPathHint')}>
          {(id) => (
            <TextInput
              id={id}
              className="font-mono"
              value={cert}
              onChange={(e) => setCert(e.target.value)}
            />
          )}
        </Field>
        {isSystemTrustStore(path) && (
          <p
            role="note"
            className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-caption"
          >
            {t('ui3.security.certs.systemStore')}
          </p>
        )}
        {!password && <p className="text-caption text-warning">{t('certs.store.needPassword')}</p>}
        {error && (
          <ErrorState variant="inline" title={t('ui3.security.certs.opFailed')} message={error} />
        )}
      </div>
    </Dialog>
  );
}

/**
 * PKCS#12 / JKS / JCEKS stores (Keystore and Truststore): opened with a
 * password typed here; entries listed with their certificates. Private keys
 * are never shown: OpenSSL runs with `-nokeys`, keytool lists certificates.
 */
export function KeystoreView({
  ctx,
  path,
  type,
}: {
  ctx: CertsCtx;
  path: string;
  type: KeystoreType;
}) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [store, setStore] = useState<Keystore | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const latest = useLatest();

  const open = async () => {
    const id = latest.begin();
    setBusy(true);
    try {
      const s = await certsApi.keystore(ctx.sessionId, path, type, password || null, ctx.sudo);
      if (!latest.isCurrent(id)) return;
      setStore(s);
      setSelected(null);
    } catch (e) {
      if (latest.isCurrent(id)) toast.error(describeError(e));
    } finally {
      if (latest.isCurrent(id)) setBusy(false);
    }
  };

  const rows = useMemo<CertRow[]>(
    () =>
      (store?.entries ?? []).flatMap((e, i) =>
        e.certificates.slice(0, 1).map((c) => ({
          id: String(i),
          cert: c,
          note: e.alias ?? `#${i + 1}`,
        })),
      ),
    [store],
  );
  const entry = selected !== null ? store?.entries[Number(selected)] : undefined;
  const editable = !!ctx.env?.keytool && store?.state === 'ok';

  const remove = async (alias: string) => {
    try {
      const done = await runConfirmed((confirmed) =>
        certsApi.keystoreDelete(ctx.sessionId, path, alias, password, ctx.sudo, confirmed),
      );
      if (done !== null) {
        toast.success(t('certs.store.deleted', { alias }));
        await open();
      }
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void open();
        }}
      >
        <Input
          size="sm"
          type="password"
          autoComplete="off"
          aria-label={t('certs.store.password')}
          placeholder={t('certs.store.password')}
          className="w-48"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button size="sm" type="submit" variant="primary" busy={busy} icon={<LockOpen size={16} />}>
          {t('certs.store.open')}
        </Button>
        {editable && (
          <Button
            size="sm"
            icon={<FilePlus2 size={16} />}
            disabled={!password}
            title={password ? undefined : t('certs.store.needPassword')}
            onClick={() => setImporting(true)}
          >
            {t('certs.store.import')}
          </Button>
        )}
      </form>
      <p className="text-caption text-muted-foreground">{t('certs.store.passwordHint')}</p>
      {editable && isSystemTrustStore(path) && (
        <p
          role="note"
          className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-caption"
        >
          {t('ui3.security.certs.systemStore')}
        </p>
      )}
      {store && store.state !== 'ok' && (
        <ErrorState
          variant="inline"
          title={t('ui3.security.certs.storeFailed')}
          message={t(STATE[store.state])}
          details={store.message ?? undefined}
        />
      )}
      {store?.state === 'ok' && (
        <>
          <p className="text-caption text-muted-foreground">
            {t('certs.store.summary', {
              type: store.storeType ?? '—',
              tool: store.tool ?? '—',
              n: store.entries.length,
            })}
            {store.legacy && ` · ${t('certs.store.legacy')}`}
          </p>
          {store.integrityUnverified && (
            <p
              role="note"
              className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-caption"
            >
              {t('certs.store.unverified')}
            </p>
          )}
          {rows.length === 0 ? (
            <p className="text-caption text-muted-foreground">{t('certs.store.empty')}</p>
          ) : (
            <div
              className="flex min-h-0 shrink-0 flex-col overflow-hidden rounded-lg border border-border [--dt-bg:var(--card)]"
              style={fitTableHeight(rows.length, 8)}
            >
              <CertTable
                label={t('certs.store.entries')}
                rows={rows}
                selected={selected}
                onSelect={setSelected}
                noteHeader={t('certs.store.alias')}
              />
            </div>
          )}
          {entry && (
            <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center gap-2 text-caption">
                <span className="font-medium">{entry.alias ?? '—'}</span>
                <span className="text-muted-foreground">{t(ENTRY_TYPE[entry.entryType])}</span>
                {entry.created && (
                  <span className="text-muted-foreground">
                    {t('certs.store.created', { date: entry.created })}
                  </span>
                )}
                {entry.certificates.length > 1 && (
                  <span className="text-muted-foreground">
                    {t('certs.store.chainLength', { n: entry.certificates.length })}
                  </span>
                )}
                <span className="flex-1" />
                {editable && entry.alias && (
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<Trash2 size={16} />}
                    disabled={!password}
                    title={password ? undefined : t('certs.store.needPassword')}
                    onClick={() => void remove(entry.alias!)}
                  >
                    {t('certs.store.delete')}
                  </Button>
                )}
              </div>
              {entry.certificates[0] && (
                <CertDetails cert={entry.certificates[0]} gostAvailable={ctx.env?.gost} />
              )}
            </div>
          )}
        </>
      )}
      {importing && (
        <ImportDialog
          ctx={ctx}
          path={path}
          password={password}
          onClose={() => setImporting(false)}
          onDone={() => {
            setImporting(false);
            void open();
          }}
        />
      )}
    </div>
  );
}
