import { useMemo, useState } from 'react';
import { Fingerprint, KeyRound, Plus, RotateCcw, Trash2, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import type { WebauthnKey } from '@jafari-terminal/shared-types/team';

import { errorMessage, isApiError } from '../api/errors';
import { useApi } from '../app/api-context';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { GuidePanel } from '../components/guide-panel';
import { ToolbarCount } from '../components/layout';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useServerTable } from '../lib/use-server-table';
import { defaultAuthenticator, type Authenticator } from '../lib/webauthn';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { CodeInput } from '../ui/code-input';
import { Input } from '../ui/input';

/** The server's limit of keys per member (`myKeys.limit`). */
const MAX_KEYS = 10;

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
  // The server sorts and pages (at most `MAX_KEYS` keys: one page in practice).
  const table = useServerTable({
    key: 'my-webauthn-keys',
    fetch: (q) => api.pageMyWebauthnKeys(q),
    initialFilters: {},
  });
  const query = table.query;
  const page = query.data;
  const remove = useAction();
  const [removing, setRemoving] = useState<WebauthnKey>();
  const [adding, setAdding] = useState(false);
  const supported = authenticator.available();
  const now = nowUnix();

  const columns: Column<WebauthnKey>[] = [
    {
      // Two lines: the name the member gave, then the key's algorithm.
      id: 'name',
      header: t('myKeys.col.name'),
      sortable: true,
      cell: (k) => (
        <div className="min-w-0">
          <p className="font-medium break-words">{k.name}</p>
          <p className="text-xs leading-4 whitespace-nowrap text-muted-foreground">
            <span className="sr-only">{t('myKeys.col.algorithm')}: </span>
            {k.algorithm}
          </p>
        </div>
      ),
    },
    {
      id: 'uv',
      header: t('myKeys.col.verification'),
      className: 'whitespace-nowrap',
      cell: (k) => (k.userVerified ? t('myKeys.verified') : t('myKeys.presence')),
    },
    {
      id: 'added',
      header: t('myKeys.col.added'),
      className: 'whitespace-nowrap',
      sortable: true,
      cell: (k) => formatTime(k.createdAt),
    },
    {
      id: 'used',
      header: t('myKeys.col.lastUsed'),
      className: 'whitespace-nowrap',
      sortable: true,
      cell: (k) =>
        k.lastUsedAt ? (
          <time title={formatTime(k.lastUsedAt)}>{formatAgo(k.lastUsedAt, now)}</time>
        ) : (
          <span className="text-muted-foreground">{t('myKeys.never')}</span>
        ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-16',
      actions: true,
      cell: (k) => (
        <IconButton
          label={t('myKeys.remove')}
          icon={<Trash2 />}
          variant="danger"
          onClick={() => setRemoving(k)}
        />
      ),
    },
  ];

  // The guide takes the free height of the page, except under the empty state.
  const empty = page?.unfiltered === 0;
  const addButton = supported && (
    <Button onClick={() => setAdding(true)}>
      <Plus aria-hidden />
      {t('myKeys.add')}
    </Button>
  );

  return (
    <Page title={t('nav.myKeys')} subtitle={t('myKeys.subtitle')} actions={addButton}>
      {!supported && (
        <Alert role="status" variant="warning">
          <TriangleAlert aria-hidden />
          <AlertDescription>{t('myKeys.unsupported')}</AlertDescription>
        </Alert>
      )}
      <QueryView
        query={query}
        fill={false}
        skeletonRows={2}
        skeletonColumns={5}
        isEmpty={(p) => p.unfiltered === 0}
        inTable
        empty={
          <EmptyState
            bordered
            icon={<KeyRound />}
            title={t('myKeys.empty.title')}
            description={t('myKeys.empty.description')}
          />
        }
      >
        {() => (
          <DataTable
            caption={t('nav.myKeys')}
            columns={columns}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={query.refreshing}
            rowKey={(k) => k.id}
          />
        )}
      </QueryView>
      <GuidePanel
        fill={!empty}
        title={t('myKeys.guide.title')}
        subtitle={t('myKeys.guide.subtitle')}
        actions={
          page && (
            <ToolbarCount>{t('myKeys.count', { n: page.unfiltered, max: MAX_KEYS })}</ToolbarCount>
          )
        }
        steps={[
          {
            icon: Fingerprint,
            title: t('myKeys.guide.signIn.title'),
            text: t('myKeys.guide.signIn.text'),
          },
          { icon: Plus, title: t('myKeys.guide.add.title'), text: t('myKeys.guide.add.text') },
          {
            icon: RotateCcw,
            title: t('myKeys.guide.reset.title'),
            text: t('myKeys.guide.reset.text'),
          },
        ]}
      />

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
            autoFocus
            maxLength={64}
            aria-describedby={describedBy}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label={t('login.totp')} hint={t('login.totpHint')}>
        {({ id, describedBy }) => (
          <CodeInput
            id={id}
            length={6}
            groupSize={3}
            aria-label={t('login.totp')}
            aria-describedby={describedBy}
            value={totp}
            onChange={setTotp}
          />
        )}
      </Field>
      {waiting && (
        <Alert role="status" variant="info">
          <Fingerprint aria-hidden />
          <AlertDescription>{t('myKeys.dialog.waiting')}</AlertDescription>
        </Alert>
      )}
    </FormDialog>
  );
}
