import { useMemo, useState } from 'react';
import { KeyRound, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { WebauthnKey } from '@jafari-terminal/shared-types/team';

import { errorMessage, isApiError } from '../api/errors';
import { useApi } from '../app/api-context';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { defaultAuthenticator, type Authenticator } from '../lib/webauthn';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';

/** The server's 403 on adding a key says why: a Terminal hand-off session or an SSO account. */
function forbiddenReason(e: unknown): string {
  return /single sign-on/i.test(errorMessage(e)) ? t('myKeys.localOnly') : t('myKeys.handoff');
}

/**
 * «My account → Security keys»: the signed-in member's own WebAuthn keys.
 * Adding one needs the browser session of a password sign-in and a current
 * authenticator code (step-up); the server checks both.
 */
export function SecurityKeysScreen({ authenticator: given }: { authenticator?: Authenticator }) {
  const api = useApi();
  const authenticator = useMemo(() => given ?? defaultAuthenticator(), [given]);
  const query = useQuery(() => api.myWebauthnKeys(), 'my-webauthn-keys');
  const remove = useAction();
  const [removing, setRemoving] = useState<WebauthnKey>();
  const [adding, setAdding] = useState(false);
  const supported = authenticator.available();
  const now = nowUnix();

  const columns: Column<WebauthnKey>[] = [
    {
      id: 'name',
      header: t('myKeys.col.name'),
      cell: (k) => <span className="font-medium">{k.name}</span>,
    },
    { id: 'alg', header: t('myKeys.col.algorithm'), cell: (k) => k.algorithm },
    {
      id: 'uv',
      header: t('myKeys.col.verification'),
      cell: (k) => (k.userVerified ? t('myKeys.verified') : t('myKeys.presence')),
    },
    { id: 'added', header: t('myKeys.col.added'), cell: (k) => formatTime(k.createdAt) },
    {
      id: 'used',
      header: t('myKeys.col.lastUsed'),
      cell: (k) => (k.lastUsedAt ? formatAgo(k.lastUsedAt, now) : t('myKeys.never')),
    },
    {
      id: 'actions',
      header: '',
      actions: true,
      cell: (k) => (
        <IconButton label={t('myKeys.remove')} icon={<Trash2 />} onClick={() => setRemoving(k)} />
      ),
    },
  ];

  return (
    <Page
      title={t('nav.myKeys')}
      subtitle={t('myKeys.subtitle')}
      actions={
        supported && (
          <Button onClick={() => setAdding(true)}>
            <Plus />
            {t('myKeys.add')}
          </Button>
        )
      }
    >
      {!supported && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body">
          {t('myKeys.unsupported')}
        </p>
      )}
      <QueryView
        query={query}
        isEmpty={(keys) => keys.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<KeyRound />}
            title={t('myKeys.empty.title')}
            description={t('myKeys.empty.description')}
          />
        }
      >
        {(keys) => (
          <DataTable caption={t('nav.myKeys')} columns={columns} rows={keys} rowKey={(k) => k.id} />
        )}
      </QueryView>
      <p className="text-caption text-muted-foreground">{t('myKeys.limit')}</p>

      <AddKeyDialog
        open={adding}
        authenticator={authenticator}
        onOpenChange={setAdding}
        onAdded={() => {
          setAdding(false);
          query.reload();
        }}
      />
      <ConfirmDialog
        open={removing !== undefined}
        onOpenChange={(open) => !open && setRemoving(undefined)}
        title={t('myKeys.remove.title', { name: removing?.name ?? '' })}
        confirmLabel={t('myKeys.remove.confirm')}
        destructive
        busy={remove.busy}
        onConfirm={() => {
          const target = removing;
          if (!target) return;
          void remove
            .run(() => api.removeWebauthnKey(target.id), t('myKeys.removed', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setRemoving(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>{t('myKeys.remove.effect')}</p>
      </ConfirmDialog>
    </Page>
  );
}

function AddKeyDialog({
  open,
  authenticator,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  authenticator: Authenticator;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const api = useApi();
  const [name, setName] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string>();

  const close = (next: boolean) => {
    if (!next) {
      setName('');
      setTotp('');
      setError(undefined);
    }
    onOpenChange(next);
  };

  const submit = async () => {
    const keyName = name.trim();
    if (!keyName) {
      setError(t('myKeys.dialog.nameRequired'));
      return;
    }
    if (!/^\d{6}$/.test(totp)) {
      setError(t('login.totpFormat'));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      let options;
      try {
        options = await api.startWebauthnRegistration(totp);
      } catch (e) {
        setError(
          isApiError(e, 'forbidden')
            ? forbiddenReason(e)
            : // Start refuses one field only: the code.
              isApiError(e, 'invalid')
              ? t('login.totpInvalid')
              : errorMessage(e),
        );
        return;
      }
      setWaiting(true);
      let credential;
      try {
        credential = await authenticator.create(options.publicKey);
      } catch {
        setError(t('myKeys.dialog.cancelled'));
        return;
      } finally {
        setWaiting(false);
      }
      try {
        const added = await api.finishWebauthnRegistration({ name: keyName, credential });
        toast.success(t('myKeys.added', { name: added.name }));
        setName('');
        setTotp('');
        onAdded();
      } catch (e) {
        setError(errorMessage(e));
      }
    } finally {
      setBusy(false);
      // A code works once: the next attempt needs the next one.
      setTotp('');
    }
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title={t('myKeys.dialog.title')}
      description={t('myKeys.dialog.lead')}
      submitLabel={t('myKeys.dialog.submit')}
      busy={busy}
      error={error}
      onSubmit={() => void submit()}
    >
      <Field label={t('myKeys.dialog.name')} hint={t('myKeys.dialog.nameHint')}>
        {({ id, describedBy }) => (
          <Input
            id={id}
            maxLength={64}
            aria-describedby={describedBy}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label={t('login.totp')} hint={t('login.totpHint')}>
        {({ id, describedBy }) => (
          <Input
            id={id}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            aria-describedby={describedBy}
            className="font-mono tracking-widest"
            value={totp}
            onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))}
          />
        )}
      </Field>
      {waiting && (
        <p role="status" className="text-body text-muted-foreground">
          {t('myKeys.dialog.waiting')}
        </p>
      )}
    </FormDialog>
  );
}
