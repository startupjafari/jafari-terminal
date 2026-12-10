import { useState } from 'react';
import { Hammer, OctagonX, Plus, Siren } from 'lucide-react';
import type { BreakGlassCertificate, BreakGlassIssued } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { Link } from '../app/router';
import { useMe } from '../app/session';
import { CodeBlock, CopyButton, DownloadButton } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

const LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/;
const KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/=]{40,}( .*)?$/;
export const BREAK_GLASS_MAX_DAYS = 90;
/** `admin::clean_text(…, 500, …)` of the server: 1–500 characters, no control characters. */
export const BREAK_GLASS_JUSTIFICATION_MAX = 500;

/** Whether the server would take this justification (it trims first). */
export function justificationValid(value: string): boolean {
  const text = value.trim();
  return (
    text !== '' &&
    [...text].length <= BREAK_GLASS_JUSTIFICATION_MAX &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/.test(text)
  );
}

export type BreakGlassState = 'valid' | 'expired' | 'revoked';

export function breakGlassState(c: BreakGlassCertificate, now: number): BreakGlassState {
  if (c.revokedAt !== null) return 'revoked';
  return c.validBefore > now ? 'valid' : 'expired';
}

/**
 * Emergency access (TD-014, ADMIN_GUIDE §24). Everybody who reads the audit
 * log sees the list; only the owner issues and revokes. The certificate is
 * answered once and stored nowhere: the dialog says so and offers copy and
 * download before it is gone.
 */
export function BreakGlassScreen() {
  const api = useApi();
  const isOwner = useMe().member.role === 'owner';
  const query = useQuery(() => api.listBreakGlass(), 'break-glass');
  const [issuing, setIssuing] = useState(false);
  const [revoking, setRevoking] = useState<BreakGlassCertificate>();
  const now = nowUnix();

  const columns: Column<BreakGlassCertificate>[] = [
    {
      id: 'label',
      header: t('breakGlass.col.label'),
      cell: (c) => (
        <div className="flex min-w-0 flex-col">
          <span className="font-mono font-medium">{c.label}</span>
          <span className="font-mono text-caption break-all text-muted-foreground">{c.keyId}</span>
        </div>
      ),
    },
    {
      id: 'justification',
      header: t('breakGlass.col.justification'),
      className: 'max-w-72',
      cell: (c) =>
        c.justification ? (
          <span className="text-body break-words whitespace-pre-wrap">{c.justification}</span>
        ) : (
          <span className="text-subtle-foreground" title={t('breakGlass.noJustificationHint')}>
            {t('breakGlass.noJustification')}
          </span>
        ),
    },
    {
      id: 'serial',
      header: t('breakGlass.col.serial'),
      cell: (c) => <span className="font-mono text-mono">{c.serial}</span>,
    },
    {
      id: 'state',
      header: t('breakGlass.col.state'),
      cell: (c) => {
        const state = breakGlassState(c, now);
        return (
          <div className="flex flex-col items-start gap-0.5">
            <Badge
              variant={state === 'valid' ? 'destructive' : 'secondary'}
              className={state === 'valid' ? 'font-semibold uppercase' : undefined}
            >
              {t(`breakGlass.state.${state}`)}
            </Badge>
            <span className="text-caption whitespace-nowrap text-muted-foreground">
              {state === 'revoked'
                ? t('breakGlass.revokedBy', {
                    login: c.revokedByLogin ?? '—',
                    time: formatTime(c.revokedAt),
                  })
                : t('breakGlass.validBefore', { time: formatTime(c.validBefore) })}
            </span>
          </div>
        );
      },
    },
    {
      id: 'issued',
      header: t('breakGlass.col.issued'),
      cell: (c) => (
        <span className="text-caption whitespace-nowrap">
          {c.issuedByLogin}
          <br />
          <span className="text-muted-foreground">{formatTime(c.issuedAt)}</span>
        </span>
      ),
    },
    {
      id: 'used',
      header: t('breakGlass.col.lastUsed'),
      cell: (c) =>
        c.lastUsedAt === null ? (
          <span className="text-subtle-foreground">{t('breakGlass.neverUsed')}</span>
        ) : (
          <Link
            to={`/audit?kind=breakglass.used`}
            className="font-medium text-destructive underline-offset-4 hover:underline"
            title={formatTime(c.lastUsedAt)}
          >
            {t('breakGlass.usedAgo', { ago: formatAgo(c.lastUsedAt, now) })}
          </Link>
        ),
    },
    {
      id: 'fingerprint',
      header: t('breakGlass.col.fingerprint'),
      className: 'max-w-56',
      cell: (c) => (
        <span className="font-mono text-caption break-all text-muted-foreground">
          {c.fingerprint}
        </span>
      ),
    },
  ];
  if (isOwner) {
    columns.push({
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (c) =>
        c.revokedAt === null ? (
          <Button variant="outline" onClick={() => setRevoking(c)}>
            <OctagonX aria-hidden />
            {t('breakGlass.revoke.action')}
          </Button>
        ) : null,
    });
  }

  return (
    <Page
      title={t('nav.breakGlass')}
      subtitle={t('breakGlass.subtitle')}
      actions={
        isOwner && (
          <Button variant="destructive" onClick={() => setIssuing(true)}>
            <Plus aria-hidden />
            {t('breakGlass.issue.action')}
          </Button>
        )
      }
    >
      <div
        role="note"
        className="flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-body"
      >
        <Siren className="mt-0.5 size-(--icon-lg) shrink-0 text-destructive" aria-hidden />
        <div className="flex flex-col gap-1">
          <p className="font-medium">{t('breakGlass.what')}</p>
          <p className="text-caption">{t('breakGlass.servers')}</p>
          {!isOwner && <p className="text-caption">{t('breakGlass.ownerOnly')}</p>}
        </div>
      </div>
      <QueryView
        query={query}
        isEmpty={(list) => list.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<Hammer />}
            title={t('breakGlass.empty')}
            description={t('breakGlass.emptyHint')}
          />
        }
      >
        {(list) => (
          <DataTable
            caption={t('nav.breakGlass')}
            columns={columns}
            rows={list}
            rowKey={(c) => c.id}
            rowClassName={(c) =>
              breakGlassState(c, now) === 'valid' ? 'bg-destructive/5' : 'opacity-70'
            }
          />
        )}
      </QueryView>

      {issuing && (
        <IssueDialog
          onClose={(issued) => {
            setIssuing(false);
            if (issued) query.reload();
          }}
        />
      )}
      {revoking && (
        <RevokeDialog
          certificate={revoking}
          onClose={(done) => {
            setRevoking(undefined);
            if (done) query.reload();
          }}
        />
      )}
    </Page>
  );
}

function IssueDialog({ onClose }: { onClose: (issued: boolean) => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [publicKey, setPublicKey] = useState('');
  const [label, setLabel] = useState('');
  const [days, setDays] = useState('');
  const [justification, setJustification] = useState('');
  const [tried, setTried] = useState(false);
  const [issued, setIssued] = useState<BreakGlassIssued>();

  const daysNumber = days.trim() === '' ? undefined : Number(days);
  const errors = {
    publicKey: KEY_RE.test(publicKey.trim()) ? undefined : t('breakGlass.form.keyInvalid'),
    label: LABEL_RE.test(label.trim()) ? undefined : t('breakGlass.form.labelInvalid'),
    days:
      daysNumber === undefined ||
      (Number.isInteger(daysNumber) && daysNumber >= 1 && daysNumber <= BREAK_GLASS_MAX_DAYS)
        ? undefined
        : t('breakGlass.form.daysInvalid', { max: BREAK_GLASS_MAX_DAYS }),
    justification: justificationValid(justification)
      ? undefined
      : t('breakGlass.form.justificationInvalid', { max: BREAK_GLASS_JUSTIFICATION_MAX }),
  };

  const submit = () => {
    setTried(true);
    if (errors.publicKey || errors.label || errors.days || errors.justification) return;
    void action.run(async () => {
      setIssued(
        await api.issueBreakGlass({
          publicKey: publicKey.trim(),
          label: label.trim(),
          ttlDays: daysNumber ?? null,
          justification: justification.trim(),
        }),
      );
    });
  };

  if (issued) {
    const filename = `${issued.info.label}-cert.pub`;
    return (
      <FormDialog
        open
        wide
        onOpenChange={(open) => !open && onClose(true)}
        title={t('breakGlass.issued.title', { label: issued.info.label })}
        submitLabel={t('common.close')}
        hideSubmit
        onSubmit={() => onClose(true)}
      >
        <p
          role="alert"
          className="rounded-lg border-2 border-destructive bg-destructive/10 px-3 py-2 text-body font-medium"
        >
          {t('breakGlass.issued.once')}
        </p>
        <CodeBlock
          value={issued.certificate}
          copyLabel={t('breakGlass.issued.copy')}
          label={t('breakGlass.issued.certificate')}
        />
        <div className="flex flex-wrap gap-2">
          <CopyButton value={issued.certificate} label={t('breakGlass.issued.copy')} />
          <DownloadButton
            value={issued.certificate}
            filename={filename}
            label={t('breakGlass.issued.download', { file: filename })}
          />
        </div>
        <ul className="list-disc pl-5 text-caption text-muted-foreground">
          <li>{t('breakGlass.issued.step1', { file: filename })}</li>
          <li>{t('breakGlass.issued.step2')}</li>
          <li>{t('breakGlass.issued.step3', { time: formatTime(issued.info.validBefore) })}</li>
        </ul>
        {issued.info.justification && (
          <p className="text-caption break-words text-muted-foreground">
            {t('breakGlass.col.justification')}: {issued.info.justification}
          </p>
        )}
        <p className="font-mono text-caption text-muted-foreground">
          {issued.info.keyId} · {issued.info.fingerprint}
        </p>
      </FormDialog>
    );
  }

  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => !open && onClose(false)}
      title={t('breakGlass.issue.title')}
      description={t('breakGlass.issue.description')}
      submitLabel={t('breakGlass.issue.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <Field
        label={t('breakGlass.form.publicKey')}
        hint={t('breakGlass.form.publicKeyHint')}
        error={tried ? errors.publicKey : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={3}
            size="sm"
            value={publicKey}
            autoFocus
            spellCheck={false}
            placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… break-glass"
            className="font-mono"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setPublicKey(e.target.value)}
          />
        )}
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field
          label={t('breakGlass.form.label')}
          hint={t('breakGlass.form.labelHint')}
          error={tried ? errors.label : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={label}
              placeholder="safe-1"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setLabel(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('breakGlass.form.days')}
          hint={t('breakGlass.form.daysHint', { max: BREAK_GLASS_MAX_DAYS })}
          error={tried ? errors.days : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={days}
              inputMode="numeric"
              placeholder="30"
              className="w-32"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setDays(e.target.value.replace(/\D/g, ''))}
            />
          )}
        </Field>
      </div>
      <Field
        label={t('breakGlass.form.justification')}
        hint={t('breakGlass.form.justificationHint', { max: BREAK_GLASS_JUSTIFICATION_MAX })}
        error={tried ? errors.justification : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={2}
            size="sm"
            value={justification}
            required
            aria-required
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setJustification(e.target.value)}
          />
        )}
      </Field>
      <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption">
        {t('breakGlass.issue.privateKey')}
      </p>
    </FormDialog>
  );
}

function RevokeDialog({
  certificate,
  onClose,
}: {
  certificate: BreakGlassCertificate;
  onClose: (done: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [reason, setReason] = useState('');
  const tooLong = reason.length > 500;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('breakGlass.revoke.title', { label: certificate.label })}
      submitLabel={t('breakGlass.revoke.confirm')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={() => {
        if (tooLong) return;
        void action
          .run(
            () => api.revokeBreakGlass(certificate.id, reason.trim()),
            t('breakGlass.revoke.done', { label: certificate.label }),
          )
          .then((ok) => ok && onClose(true));
      }}
    >
      <p className="text-body">{t('breakGlass.revoke.effect')}</p>
      <Field
        label={t('breakGlass.revoke.reason')}
        error={tooLong ? t('access.comment.long', { n: 500 }) : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={2}
            size="sm"
            value={reason}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
