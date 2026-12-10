import { useState } from 'react';
import {
  Eye,
  Hammer,
  KeyRound,
  OctagonX,
  Plus,
  ShieldOff,
  Siren,
  TimerOff,
  TriangleAlert,
} from 'lucide-react';
import type { BreakGlassCertificate, BreakGlassIssued } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { Link } from '../app/router';
import { useMe } from '../app/session';
import {
  ApprovalsColumn,
  COMMENT_MAX,
  CommentField,
  RowAction,
} from '../components/approvals-bits';
import { CodeBlock, CopyButton, DownloadButton } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { FilterField, FilterPanel, countActive } from '../components/filter-panel';
import { DetailsList, FormGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useServerTable } from '../lib/use-server-table';
import { cn } from '../lib/utils';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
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
const BREAK_GLASS_STATES: readonly BreakGlassState[] = ['valid', 'expired', 'revoked'];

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
  const table = useServerTable({
    key: 'break-glass',
    fetch: (q) => api.pageBreakGlass(q),
    initialFilters: { state: null as BreakGlassState | null },
  });
  const query = table.query;
  const [issuing, setIssuing] = useState(false);
  const [revoking, setRevoking] = useState<BreakGlassCertificate>();
  const [viewing, setViewing] = useState<BreakGlassCertificate>();
  const now = nowUnix();

  // Counted by the server's clock over the whole list, not only this page.
  const valid = table.count('valid');
  const used = table.count('used');

  const columns: Column<BreakGlassCertificate>[] = [
    {
      id: 'label',
      header: t('breakGlass.col.label'),
      className: 'w-[14%]',
      sortable: true,
      cell: (c) => (
        <div className="flex min-w-0 flex-col">
          <span className="font-mono font-medium break-all">{c.label}</span>
          <span className={cn(CELL_NOTE, 'whitespace-nowrap tabular-nums')}>
            {t('breakGlass.serialNo', { serial: c.serial })}
          </span>
        </div>
      ),
    },
    {
      id: 'justification',
      header: t('breakGlass.col.justification'),
      cell: (c) =>
        c.justification ? (
          <span className="break-words whitespace-pre-wrap">{c.justification}</span>
        ) : (
          <span className="text-subtle-foreground" title={t('breakGlass.noJustificationHint')}>
            {t('breakGlass.noJustification')}
          </span>
        ),
    },
    {
      id: 'state',
      header: t('breakGlass.col.state'),
      className: 'w-px',
      cell: (c) => (
        <div className="flex flex-col items-start gap-1">
          <StateBadge state={breakGlassState(c, now)} />
          <span className={cn(CELL_NOTE, 'whitespace-nowrap tabular-nums')}>
            <StateNote certificate={c} now={now} />
          </span>
        </div>
      ),
    },
    {
      id: 'issued',
      header: t('breakGlass.col.issued'),
      className: 'w-px',
      sortable: true,
      cell: (c) => (
        <div className="flex min-w-0 flex-col">
          <span className="break-words">{c.issuedByLogin}</span>
          <span className={cn(CELL_NOTE, 'whitespace-nowrap tabular-nums')}>
            {formatTime(c.issuedAt)}
          </span>
        </div>
      ),
    },
    {
      id: 'used',
      header: t('breakGlass.col.lastUsed'),
      className: 'w-[14%]',
      sortable: true,
      cell: (c) => <LastUsed certificate={c} now={now} />,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (c) => (
        <>
          <IconButton
            label={t('breakGlass.details.action', { label: c.label })}
            icon={<Eye />}
            onClick={() => setViewing(c)}
          />
          {isOwner && c.revokedAt === null && (
            <RowAction
              label={t('breakGlass.revoke.action')}
              icon={<OctagonX aria-hidden />}
              onClick={() => setRevoking(c)}
            />
          )}
        </>
      ),
    },
  ];

  return (
    <Page
      title={t('nav.breakGlass')}
      subtitle={t('breakGlass.subtitle')}
      actions={
        <>
          <FilterPanel
            label={t('filterPanel.title')}
            active={countActive(table.filters)}
            onReset={() => table.setFilters({ state: null })}
          >
            <FilterField label={t('breakGlass.col.state')}>
              {(id) => (
                <Select
                  value={table.filters.state ?? 'all'}
                  onValueChange={(v) =>
                    table.setFilters({ state: v === 'all' ? null : (v as BreakGlassState) })
                  }
                >
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('devices.filter.all')}</SelectItem>
                    {BREAK_GLASS_STATES.map((st) => (
                      <SelectItem key={st} value={st}>
                        {t(`breakGlass.state.${st}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </FilterField>
          </FilterPanel>
          {isOwner && (
            <Button variant="destructive" onClick={() => setIssuing(true)}>
              <Plus aria-hidden />
              {t('breakGlass.issue.action')}
            </Button>
          )}
        </>
      }
    >
      <ApprovalsColumn>
        <StatGrid>
          <MetricTile
            icon={KeyRound}
            tone={valid ? 'danger' : 'default'}
            label={t('breakGlass.kpi.valid')}
            value={valid}
            hint={t('breakGlass.kpi.validHint')}
            loading={query.loading}
          />
          <MetricTile
            icon={TriangleAlert}
            tone={used ? 'warning' : 'default'}
            label={t('breakGlass.kpi.used')}
            value={used}
            hint={t('breakGlass.kpi.usedHint')}
            loading={query.loading}
          />
          <MetricTile
            icon={TimerOff}
            label={t('breakGlass.kpi.expired')}
            value={table.count('expired')}
            hint={t('breakGlass.kpi.expiredHint')}
            loading={query.loading}
          />
          <MetricTile
            icon={ShieldOff}
            label={t('breakGlass.kpi.revoked')}
            value={table.count('revoked')}
            hint={t('breakGlass.kpi.revokedHint')}
            loading={query.loading}
          />
        </StatGrid>
        <Alert role="note" variant="destructive">
          <Siren aria-hidden />
          <AlertTitle>{t('breakGlass.what')}</AlertTitle>
          <AlertDescription>
            <p>{t('breakGlass.servers')}</p>
            {!isOwner && <p>{t('breakGlass.ownerOnly')}</p>}
          </AlertDescription>
        </Alert>
        <Toolbar
          actions={
            query.data && (
              <ToolbarCount>
                {t('members.count', { shown: query.data.total, total: query.data.unfiltered })}
              </ToolbarCount>
            )
          }
        >
          <SearchInput
            className="w-80 max-w-full"
            value={table.search}
            onValueChange={table.setSearch}
            placeholder={t('breakGlass.search')}
            disabled={!query.data?.unfiltered}
          />
        </Toolbar>
        <QueryView
          query={query}
          skeletonColumns={6}
          isEmpty={(p) => p.unfiltered === 0}
          empty={
            <EmptyState
              bordered
              icon={<Hammer />}
              title={t('breakGlass.empty')}
              description={t('breakGlass.emptyHint')}
              action={
                isOwner && (
                  <Button variant="destructive" onClick={() => setIssuing(true)}>
                    <Plus aria-hidden />
                    {t('breakGlass.issue.action')}
                  </Button>
                )
              }
            />
          }
        >
          {() => (
            <DataTable
              fill
              caption={t('nav.breakGlass')}
              columns={columns}
              rows={table.rows}
              sort={table.sort}
              onSortChange={table.onSortChange}
              pagination={table.pagination}
              busy={query.refreshing}
              rowKey={(c) => c.id}
              onRowClick={setViewing}
              rowLabel={(c) => t('breakGlass.details.action', { label: c.label })}
              empty={<EmptyState kind="filtered" onResetFilter={table.reset} />}
            />
          )}
        </QueryView>
      </ApprovalsColumn>

      <DetailsSheet certificate={viewing} now={now} onClose={() => setViewing(undefined)} />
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

/** A second line of a table cell: small and muted. */
const CELL_NOTE = 'text-xs leading-4 text-muted-foreground';

function StateBadge({ state }: { state: BreakGlassState }) {
  // A valid break-glass certificate is a live shared secret: it is the alarming state.
  return (
    <Badge variant={state === 'valid' ? 'destructive' : 'secondary'}>
      {t(`breakGlass.state.${state}`)}
    </Badge>
  );
}

/** Under the state: until when it is valid, or who revoked it and when. */
function StateNote({ certificate: c, now }: { certificate: BreakGlassCertificate; now: number }) {
  return breakGlassState(c, now) === 'revoked'
    ? t('breakGlass.revokedBy', { login: c.revokedByLogin ?? '—', time: formatTime(c.revokedAt) })
    : t('breakGlass.validBefore', { time: formatTime(c.validBefore) });
}

function LastUsed({ certificate: c, now }: { certificate: BreakGlassCertificate; now: number }) {
  return c.lastUsedAt === null ? (
    <span className="text-subtle-foreground">{t('breakGlass.neverUsed')}</span>
  ) : (
    <Link
      to={`/audit?kind=breakglass.used`}
      className="font-medium text-destructive underline-offset-4 hover:underline"
      title={formatTime(c.lastUsedAt)}
    >
      {t('breakGlass.usedAgo', { ago: formatAgo(c.lastUsedAt, now) })}
    </Link>
  );
}

/** Everything about one certificate, with the long technical values in copyable blocks. */
function DetailsSheet({
  certificate: c,
  now,
  onClose,
}: {
  certificate: BreakGlassCertificate | undefined;
  now: number;
  onClose: () => void;
}) {
  return (
    <Dialog open={c !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="lg"
        tabIndex={-1}
        // Focus the window itself: the first control is a copy button, and focusing
        // it would open its tooltip over the content.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus();
        }}
      >
        {c && (
          <>
            <DialogHeader>
              <DialogTitle>{t('breakGlass.issued.title', { label: c.label })}</DialogTitle>
              <DialogDescription>{t('breakGlass.details.description')}</DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <DetailsList
                layout="rows"
                items={[
                  {
                    label: t('breakGlass.col.state'),
                    value: (
                      <div className="flex flex-col items-start gap-1">
                        <StateBadge state={breakGlassState(c, now)} />
                        <span className={cn(CELL_NOTE, 'tabular-nums')}>
                          <StateNote certificate={c} now={now} />
                        </span>
                      </div>
                    ),
                  },
                  {
                    label: t('breakGlass.col.serial'),
                    value: <span className="tabular-nums">{c.serial}</span>,
                    mono: true,
                  },
                  {
                    label: t('breakGlass.col.issued'),
                    value: (
                      <div className="flex flex-col">
                        <span>{c.issuedByLogin}</span>
                        <span className={cn(CELL_NOTE, 'tabular-nums')}>
                          {formatTime(c.issuedAt)}
                        </span>
                      </div>
                    ),
                  },
                  {
                    label: t('breakGlass.col.lastUsed'),
                    value: <LastUsed certificate={c} now={now} />,
                  },
                  {
                    label: t('breakGlass.col.justification'),
                    value: c.justification ? (
                      <span className="break-words whitespace-pre-wrap">{c.justification}</span>
                    ) : (
                      <span className="text-subtle-foreground">
                        {t('breakGlass.noJustificationHint')}
                      </span>
                    ),
                  },
                ]}
              />
              <DetailsList
                columns={1}
                items={[
                  {
                    label: t('breakGlass.details.keyId'),
                    value: (
                      <CodeBlock value={c.keyId} copyLabel={t('breakGlass.details.copyKeyId')} />
                    ),
                  },
                  {
                    label: t('breakGlass.col.fingerprint'),
                    value: (
                      <CodeBlock
                        value={c.fingerprint}
                        copyLabel={t('breakGlass.details.copyFingerprint')}
                      />
                    ),
                  },
                ]}
              />
            </DialogBody>
          </>
        )}
      </DialogContent>
    </Dialog>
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
        size="lg"
        onOpenChange={(open) => !open && onClose(true)}
        title={t('breakGlass.issued.title', { label: issued.info.label })}
        submitLabel={t('common.close')}
        hideSubmit
        onSubmit={() => onClose(true)}
      >
        <Alert variant="destructive">
          <Siren aria-hidden />
          <AlertTitle>{t('breakGlass.issued.once')}</AlertTitle>
        </Alert>
        <CodeBlock
          value={issued.certificate}
          copyLabel={t('breakGlass.issued.copy')}
          label={t('breakGlass.issued.certificate')}
        />
        <div className="grid grid-cols-2 gap-2 [&>button]:w-full">
          <CopyButton value={issued.certificate} label={t('breakGlass.issued.copy')} />
          <DownloadButton
            value={issued.certificate}
            filename={filename}
            label={t('breakGlass.issued.download', { file: filename })}
          />
        </div>
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-pretty text-muted-foreground">
          <li>{t('breakGlass.issued.step1', { file: filename })}</li>
          <li>{t('breakGlass.issued.step2')}</li>
          <li>{t('breakGlass.issued.step3', { time: formatTime(issued.info.validBefore) })}</li>
        </ol>
        <DetailsList
          columns={2}
          className="border-t border-border pt-4"
          items={[
            issued.info.justification
              ? {
                  label: t('breakGlass.col.justification'),
                  value: issued.info.justification,
                  full: true,
                }
              : null,
            { label: t('breakGlass.details.keyId'), value: issued.info.keyId, mono: true },
            {
              label: t('breakGlass.col.fingerprint'),
              value: issued.info.fingerprint,
              mono: true,
            },
          ]}
        />
      </FormDialog>
    );
  }

  return (
    <FormDialog
      open
      size="lg"
      onOpenChange={(open) => !open && onClose(false)}
      title={t('breakGlass.issue.title')}
      description={t('breakGlass.issue.description')}
      submitLabel={t('breakGlass.issue.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <FormGrid>
        <Field
          className="col-span-full"
          label={t('breakGlass.form.publicKey')}
          hint={t('breakGlass.form.publicKeyHint')}
          error={tried ? errors.publicKey : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Textarea
              id={id}
              rows={3}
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
              className="tabular-nums"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setDays(e.target.value.replace(/\D/g, ''))}
            />
          )}
        </Field>
        <Field
          className="col-span-full"
          label={t('breakGlass.form.justification')}
          hint={t('breakGlass.form.justificationHint', { max: BREAK_GLASS_JUSTIFICATION_MAX })}
          error={tried ? errors.justification : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Textarea
              id={id}
              rows={2}
              value={justification}
              required
              aria-required
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setJustification(e.target.value)}
            />
          )}
        </Field>
      </FormGrid>
      <Alert role="note" variant="warning">
        <TriangleAlert aria-hidden />
        <AlertDescription>{t('breakGlass.issue.privateKey')}</AlertDescription>
      </Alert>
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
  const tooLong = reason.length > COMMENT_MAX;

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
      <p className="text-sm text-pretty text-muted-foreground">{t('breakGlass.revoke.effect')}</p>
      <CommentField value={reason} onChange={setReason} label={t('breakGlass.revoke.reason')} />
    </FormDialog>
  );
}
