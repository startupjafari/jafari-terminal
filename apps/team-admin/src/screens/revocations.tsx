import { useMemo, useState } from 'react';
import { Ban, FileBadge, Laptop, Info, TriangleAlert, UserX } from 'lucide-react';
import type {
  Device,
  Member,
  Revocation,
  RevocationKind,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { DialogStack } from '../components/infra-bits';
import { DetailsList, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { countActive, FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useServerTable } from '../lib/use-server-table';
import { titleIfTruncated } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';

const KINDS: readonly RevocationKind[] = ['certificate', 'device', 'member'];

interface Lookup {
  members: readonly Member[];
  devices: readonly Device[];
}

/** Human name of a revocation target: login, «device (owner)» or the serial. */
export function targetLabel(r: Pick<Revocation, 'kind' | 'target'>, lookup: Lookup): string {
  if (r.kind === 'member') {
    return lookup.members.find((m) => m.id === r.target)?.login ?? r.target;
  }
  if (r.kind === 'device') {
    const device = lookup.devices.find((d) => d.id === r.target);
    if (!device) return r.target;
    const owner = lookup.members.find((m) => m.id === device.memberId)?.login;
    return owner ? `${device.name} (${owner})` : device.name;
  }
  return `#${r.target}`;
}

type KindFilter = 'all' | RevocationKind;

export function RevocationsScreen() {
  const api = useApi();
  const table = useServerTable({
    key: 'revocations',
    fetch: (q) => api.pageRevocations(q),
    initialFilters: { kind: null as RevocationKind | null },
    initialSort: { key: 'at', dir: 'desc' },
  });
  const query = table.query;
  // Names of the targets on this page, the revoke dialog's pickers and the KRL version.
  const refs = useQuery(async () => {
    const [members, devices, trust] = await Promise.all([
      api.listMembers(),
      api.listDevices(),
      api.trust(),
    ]);
    return { members, devices, trust };
  }, 'revocations:refs');
  const [revoking, setRevoking] = useState(false);
  const kind: KindFilter = table.filters.kind ?? 'all';
  const [detailsId, setDetailsId] = useState<string>();
  const lookup: Lookup = useMemo(
    () => ({ members: refs.data?.members ?? [], devices: refs.data?.devices ?? [] }),
    [refs.data],
  );
  const byLabel = (r: Revocation) =>
    r.byMemberId
      ? (lookup.members.find((m) => m.id === r.byMemberId)?.login ?? r.byMemberId)
      : t('revocations.bySystem');

  const page = query.data;
  const details = table.rows.find((r) => r.id === detailsId);

  const columns: Column<Revocation>[] = [
    {
      id: 'target',
      header: t('revocations.col.target'),
      className: 'w-[30%]',
      sortable: true,
      cell: (r) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
            {targetLabel(r, lookup)}
          </span>
          <span className="truncate text-xs text-muted-foreground" onMouseEnter={titleIfTruncated}>
            {t(`revocations.kind.${r.kind}` as MessageKey)}
            {r.kind !== 'certificate' && <span className="font-mono"> · {r.target}</span>}
          </span>
        </div>
      ),
    },
    {
      id: 'reason',
      header: t('revocations.col.reason'),
      cell: (r) => (
        <span className="block truncate" onMouseEnter={titleIfTruncated}>
          {r.reason || '—'}
        </span>
      ),
    },
    {
      id: 'at',
      header: t('revocations.col.atBy'),
      className: 'w-52',
      sortable: true,
      cell: (r) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="whitespace-nowrap tabular-nums">{formatTime(r.at)}</span>
          <span className="truncate text-xs text-muted-foreground" onMouseEnter={titleIfTruncated}>
            {byLabel(r)}
          </span>
        </div>
      ),
    },
    {
      id: 'krl',
      header: t('revocations.col.krl'),
      className: 'w-32',
      numeric: true,
      sortable: true,
      cell: (r) => r.krlVersion,
    },
  ];

  const revokeButton = (
    <Button variant="destructive" onClick={() => setRevoking(true)} disabled={!refs.data}>
      <Ban aria-hidden />
      {t('revocations.add')}
    </Button>
  );

  const filters = (
    <FilterPanel
      label={t('filterPanel.title')}
      active={countActive({ kind })}
      onReset={() => table.setFilters({ kind: null })}
    >
      <FilterField label={t('revocations.col.kind')}>
        {(id) => (
          <Select
            value={kind}
            onValueChange={(v) =>
              table.setFilters({ kind: v === 'all' ? null : (v as RevocationKind) })
            }
          >
            <SelectTrigger id={id} disabled={!page?.unfiltered}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('revocations.filter.all')}</SelectItem>
              {KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {t(`revocations.kind.${k}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
    </FilterPanel>
  );

  return (
    <Page
      title={t('nav.revocations')}
      subtitle={t('revocations.subtitle')}
      actions={
        <>
          {filters}
          {revokeButton}
        </>
      }
    >
      <StatGrid>
        <MetricTile
          icon={Ban}
          tone="danger"
          label={t('revocations.kpi.total')}
          value={page?.unfiltered}
          hint={refs.data ? t('revocations.kpi.totalHint', { n: refs.data.trust.krlVersion }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={FileBadge}
          label={t('revocations.kpi.certificates')}
          value={table.count('certificate')}
          hint={t('revocations.kpi.certificatesHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Laptop}
          label={t('revocations.kpi.devices')}
          value={table.count('device')}
          hint={t('revocations.kpi.devicesHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={UserX}
          label={t('revocations.kpi.members')}
          value={table.count('member')}
          hint={t('revocations.kpi.membersHint')}
          loading={query.loading}
        />
      </StatGrid>

      <Alert role="note" className="shrink-0">
        <Info aria-hidden />
        <AlertDescription>{t('revocations.explain')}</AlertDescription>
      </Alert>

      <Toolbar
        actions={
          page && (
            <ToolbarCount>
              {t('groups.count', { shown: page.total, total: page.unfiltered })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={table.search}
          onValueChange={table.setSearch}
          placeholder={t('revocations.search')}
          disabled={!page?.unfiltered}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={4}
        isEmpty={(p) => p.unfiltered === 0}
        empty={
          <EmptyState
            bordered
            icon={<Ban />}
            title={t('revocations.empty.title')}
            description={t('revocations.empty.description')}
            action={revokeButton}
          />
        }
      >
        {() => (
          <DataTable
            fill
            fixed
            caption={t('nav.revocations')}
            columns={columns}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={query.refreshing}
            rowKey={(r) => r.id}
            onRowClick={(r) => setDetailsId(r.id)}
            rowLabel={(r) => t('revocations.details.open', { target: targetLabel(r, lookup) })}
            empty={<EmptyState kind="filtered" onResetFilter={table.reset} />}
          />
        )}
      </QueryView>

      <Dialog
        open={details !== undefined}
        onOpenChange={(open) => !open && setDetailsId(undefined)}
      >
        {details && (
          <DialogContent size="lg">
            <DialogHeader>
              <DialogTitle className="min-w-0 break-words">
                {targetLabel(details, lookup)}
              </DialogTitle>
              <DialogDescription asChild>
                <div>
                  <Badge variant="destructive">
                    {t(`revocations.kind.${details.kind}` as MessageKey)}
                  </Badge>
                </div>
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <DetailsList
                layout="rows"
                items={[
                  { label: t('revocations.col.at'), value: formatTime(details.at) },
                  { label: t('revocations.col.by'), value: byLabel(details) },
                  { label: t('revocations.details.id'), value: details.target, mono: true },
                  {
                    label: t('revocations.col.krl'),
                    value: <span className="tabular-nums">{details.krlVersion}</span>,
                  },
                  { label: t('revocations.col.reason'), value: details.reason || '—' },
                ]}
              />
              <p className="text-xs leading-4 text-pretty text-muted-foreground">
                {t(`revocations.kind.${details.kind}.hint` as MessageKey)}
              </p>
            </DialogBody>
          </DialogContent>
        )}
      </Dialog>

      {revoking && refs.data && (
        <RevokeDialog
          lookup={lookup}
          onClose={(done) => {
            setRevoking(false);
            if (done) {
              query.reload();
              // A revocation bumps the KRL version shown in the total's hint.
              refs.reload();
            }
          }}
        />
      )}
    </Page>
  );
}

function RevokeDialog({ lookup, onClose }: { lookup: Lookup; onClose: (done: boolean) => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [kind, setKind] = useState<RevocationKind>('certificate');
  const [serial, setSerial] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [memberId, setMemberId] = useState('');
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);

  const target = kind === 'certificate' ? serial.trim() : kind === 'device' ? deviceId : memberId;
  const errors = {
    target:
      kind === 'certificate'
        ? /^\d+$/.test(target)
          ? undefined
          : t('revocations.form.serialInvalid')
        : target
          ? undefined
          : t('common.required'),
    reason: reason.trim() ? undefined : t('revocations.form.reasonRequired'),
  };

  const submit = () => {
    setTried(true);
    if (errors.target || errors.reason) return;
    void action
      .run(() => api.revoke({ kind, target, reason: reason.trim() }), t('revocations.done'))
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('revocations.add')}
      description={t('revocations.form.description')}
      submitLabel={t('revocations.form.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <DialogStack>
        <Field
          label={t('revocations.form.kind')}
          hint={t(`revocations.kind.${kind}.hint` as MessageKey)}
        >
          {({ id, describedBy }) => (
            <Select value={kind} onValueChange={(v) => setKind(v as RevocationKind)}>
              <SelectTrigger id={id} aria-describedby={describedBy}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    {t(`revocations.kind.${k}` as MessageKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        {kind === 'certificate' && (
          <Field
            label={t('revocations.form.serial')}
            hint={t('revocations.form.serialHint')}
            error={tried ? errors.target : undefined}
          >
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={serial}
                inputMode="numeric"
                autoComplete="off"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                className="font-mono"
                onChange={(e) => setSerial(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </Field>
        )}
        {kind === 'device' && (
          <Field label={t('revocations.form.device')} error={tried ? errors.target : undefined}>
            {({ id, invalid }) => (
              <Select value={deviceId} onValueChange={setDeviceId}>
                <SelectTrigger id={id} aria-invalid={invalid || undefined}>
                  <SelectValue placeholder={t('revocations.form.pick')} />
                </SelectTrigger>
                <SelectContent>
                  {lookup.devices.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {targetLabel({ kind: 'device', target: d.id }, lookup)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
        )}
        {kind === 'member' && (
          <Field label={t('revocations.form.member')} error={tried ? errors.target : undefined}>
            {({ id, invalid }) => (
              <Select value={memberId} onValueChange={setMemberId}>
                <SelectTrigger id={id} aria-invalid={invalid || undefined}>
                  <SelectValue placeholder={t('revocations.form.pick')} />
                </SelectTrigger>
                <SelectContent>
                  {lookup.members.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.displayName} ({m.login})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
        )}
        <Field
          label={t('revocations.col.reason')}
          hint={t('revocations.form.reasonHint')}
          error={tried ? errors.reason : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Textarea
              id={id}
              rows={3}
              value={reason}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setReason(e.target.value)}
            />
          )}
        </Field>
        <Alert variant="destructive" role="note">
          <TriangleAlert aria-hidden />
          <AlertDescription>{t('revocations.form.warning')}</AlertDescription>
        </Alert>
      </DialogStack>
    </FormDialog>
  );
}
