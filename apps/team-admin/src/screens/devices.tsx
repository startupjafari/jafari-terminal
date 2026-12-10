import { useState } from 'react';
import {
  BadgeCheck,
  Check,
  Hourglass,
  Laptop,
  LogIn,
  PowerOff,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import type { Device, DeviceStatus, Member } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { DeviceStatusBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock, CopyIconButton } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { GuidePanel } from '../components/guide-panel';
import { DetailsList, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { countActive, FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useServerTable } from '../lib/use-server-table';
import { titleIfTruncated } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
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

type StatusFilter = 'all' | DeviceStatus;
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'pending', 'active', 'disabled'];

function platformLabel(platform: string): string {
  const key = `device.platform.${platform}`;
  return hasMessage(key) ? t(key) : platform;
}

/**
 * Columns both lists share. Secondary data sits on the second line of a cell (the
 * platform under the name, the registration under the last certificate), so the
 * table fits 1024 px; the whole fingerprint is in the details window. Both lists are
 * sorted by the server: a sortable column's `id` is its sort key (pending devices
 * come first in the `status` order).
 */
function deviceColumns(now: number, owner?: (d: Device) => Member | undefined): Column<Device>[] {
  const columns: Column<Device>[] = [
    {
      id: 'name',
      header: t('devices.col.name'),
      sortable: true,
      cell: (d) => (
        <div className="min-w-0 whitespace-nowrap">
          <p className="font-medium">{d.name}</p>
          <p className="text-xs leading-4 text-muted-foreground">{platformLabel(d.platform)}</p>
        </div>
      ),
    },
  ];
  if (owner) {
    columns.push({
      id: 'member',
      header: t('devices.col.member'),
      sortable: true,
      cell: (d) => {
        const m = owner(d);
        return m ? (
          <div className="min-w-0 whitespace-nowrap">
            <p>{m.displayName}</p>
            <p className="font-mono text-xs leading-4 text-muted-foreground">{m.login}</p>
          </div>
        ) : (
          <span className="font-mono text-mono">{d.memberId}</span>
        );
      },
    });
  }
  columns.push(
    {
      id: 'status',
      header: t('devices.col.status'),
      sortable: true,
      cell: (d) => <DeviceStatusBadge status={d.status} />,
    },
    {
      // The administrator's list has two more columns: on a page narrower than 64 rem
      // the fingerprint lives in the details window only (a container query of `Page`).
      id: 'fingerprint',
      header: t('devices.col.fingerprint'),
      className: owner ? 'hidden @5xl:table-cell' : undefined,
      cell: (d) => (
        <span
          className={
            owner
              ? 'flex max-w-40 items-center gap-1 @7xl:max-w-80'
              : 'flex max-w-72 items-center gap-1 @5xl:max-w-md'
          }
        >
          <span className="min-w-0 truncate font-mono text-mono" onMouseEnter={titleIfTruncated}>
            {d.fingerprint}
          </span>
          {/* Copying must not open the details of the row. */}
          <span className="flex shrink-0" onClick={(e) => e.stopPropagation()}>
            <CopyIconButton value={d.fingerprint} label={t('devices.copyFingerprint')} />
          </span>
        </span>
      ),
    },
    {
      id: 'cert',
      header: t('devices.col.certificate'),
      sortable: true,
      cell: (d) => (
        <div className="min-w-0 whitespace-nowrap">
          <p>
            {d.lastCertificateAt === null ? (
              <span className="text-muted-foreground">{t('devices.cert.none')}</span>
            ) : (
              <time title={formatTime(d.lastCertificateAt)}>
                {formatAgo(d.lastCertificateAt, now)}
              </time>
            )}
          </p>
          <p className="text-xs leading-4 text-muted-foreground" title={formatTime(d.createdAt)}>
            {t('devices.registeredAgo', { time: formatAgo(d.createdAt, now) })}
          </p>
        </div>
      ),
    },
  );
  return columns;
}

/** The status filter of both lists (the server filters). */
function StatusFilterPanel({
  status: value,
  onChange,
}: {
  status: DeviceStatus | null;
  onChange: (status: DeviceStatus | null) => void;
}) {
  const status: StatusFilter = value ?? 'all';
  return (
    <FilterPanel
      label={t('filterPanel.title')}
      active={countActive({ status })}
      onReset={() => onChange(null)}
    >
      <FilterField label={t('devices.col.status')}>
        {(id) => (
          <Select
            value={status}
            onValueChange={(v) => onChange(v === 'all' ? null : (v as DeviceStatus))}
          >
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_FILTERS.map((s) => (
                <SelectItem key={s} value={s}>
                  {s === 'all' ? t('devices.filter.all') : t(`device.status.${s}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
    </FilterPanel>
  );
}

export function DevicesScreen() {
  const api = useApi();
  const table = useServerTable({
    key: 'devices',
    fetch: (q) => api.pageDevices(q),
    initialFilters: { status: null as DeviceStatus | null },
    initialSort: { key: 'status', dir: 'asc' },
  });
  const query = table.query;
  // Only a lookup for the owner column and the details window: the server searches
  // and sorts by the owner itself.
  const members = useQuery(() => api.listMembers(), 'devices:members').data;
  const [viewing, setViewing] = useState<Device>();
  const [disabling, setDisabling] = useState<Device>();
  const action = useAction();
  const now = nowUnix();

  const page = query.data;
  const owner = (d: Device) => members?.find((m) => m.id === d.memberId);
  const pending = table.count('pending') ?? 0;

  const columns: Column<Device>[] = [
    ...deviceColumns(now, owner),
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-48',
      actions: true,
      cell: (d) => (
        <>
          {d.status === 'pending' && (
            <Button
              disabled={action.busy}
              onClick={() =>
                void action
                  .run(() => api.approveDevice(d.id), t('devices.approved', { name: d.name }))
                  .then((ok) => ok && query.reload())
              }
            >
              <Check aria-hidden />
              {t('devices.approve')}
            </Button>
          )}
          {d.status !== 'disabled' && (
            <IconButton
              label={t('devices.disable.action', { name: d.name })}
              icon={<PowerOff />}
              variant="danger"
              onClick={() => setDisabling(d)}
            />
          )}
        </>
      ),
    },
  ];

  const filters = (
    <StatusFilterPanel
      status={table.filters.status}
      onChange={(next) => table.setFilters({ status: next })}
    />
  );

  return (
    <Page
      title={t('nav.devices')}
      subtitle={pending ? t('devices.subtitle.pending', { n: pending }) : t('devices.subtitle')}
      className="@container"
      actions={filters}
    >
      <StatGrid>
        <MetricTile
          icon={Laptop}
          label={t('devices.kpi.total')}
          value={page?.unfiltered}
          hint={t('devices.kpi.totalHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={ShieldCheck}
          tone="success"
          label={t('devices.kpi.active')}
          value={table.count('active')}
          hint={t('devices.kpi.activeHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Hourglass}
          tone={pending ? 'warning' : 'default'}
          label={t('devices.kpi.pending')}
          value={table.count('pending')}
          hint={t('devices.kpi.pendingHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={PowerOff}
          label={t('devices.kpi.disabled')}
          value={table.count('disabled')}
          hint={t('devices.kpi.disabledHint')}
          loading={query.loading}
        />
      </StatGrid>

      <Toolbar
        actions={
          page && (
            <ToolbarCount>
              {t('devices.count', { shown: page.total, total: page.unfiltered })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={table.search}
          onValueChange={table.setSearch}
          placeholder={t('devices.search')}
          disabled={!page?.unfiltered}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={6}
        isEmpty={(p) => p.unfiltered === 0}
        empty={
          <EmptyState
            bordered
            icon={<Laptop />}
            title={t('devices.empty.title')}
            description={t('devices.empty.description')}
          />
        }
      >
        {() => (
          <DataTable
            fill
            caption={t('nav.devices')}
            columns={columns}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={query.refreshing}
            rowKey={(d) => d.id}
            onRowClick={setViewing}
            rowLabel={(d) => t('devices.details.open', { name: d.name })}
            empty={<EmptyState kind="filtered" onResetFilter={table.reset} />}
          />
        )}
      </QueryView>

      <DeviceSheet
        device={viewing}
        member={viewing && owner(viewing)}
        showMember
        now={now}
        onClose={() => setViewing(undefined)}
      />
      <ConfirmDialog
        open={disabling !== undefined}
        onOpenChange={(open) => !open && setDisabling(undefined)}
        title={t('devices.disable.title', { name: disabling?.name ?? '' })}
        confirmLabel={t('devices.disable.confirm')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = disabling;
          if (!target) return;
          void action
            .run(() => api.disableDevice(target.id), t('devices.disabled', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setDisabling(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>{t('devices.disable.effect')}</p>
        <p>{t('devices.disable.lag')}</p>
      </ConfirmDialog>
    </Page>
  );
}

/** A member's own devices: read-only, with what «pending» means for them. */
export function MyDevicesScreen() {
  const api = useApi();
  const table = useServerTable({
    key: 'my-devices',
    fetch: (q) => api.pageMyDevices(q),
    initialFilters: { status: null as DeviceStatus | null },
    initialSort: { key: 'status', dir: 'asc' },
  });
  const query = table.query;
  const page = query.data;
  const [viewing, setViewing] = useState<Device>();
  const now = nowUnix();
  // The guide takes the free height of the page, except under the empty state.
  const empty = page?.unfiltered === 0;
  return (
    <Page
      title={t('nav.myDevices')}
      subtitle={t('myDevices.subtitle')}
      className="@container"
      actions={
        !empty && (
          <StatusFilterPanel
            status={table.filters.status}
            onChange={(next) => table.setFilters({ status: next })}
          />
        )
      }
    >
      {(table.count('pending') ?? 0) > 0 && (
        <Alert role="status" variant="warning">
          <Hourglass aria-hidden />
          <AlertDescription>{t('myDevices.pendingNote')}</AlertDescription>
        </Alert>
      )}
      {!empty && (
        <Toolbar
          actions={
            page && (
              <ToolbarCount>
                {t('devices.count', { shown: page.total, total: page.unfiltered })}
              </ToolbarCount>
            )
          }
        >
          <SearchInput
            className="w-80 max-w-full"
            value={table.search}
            onValueChange={table.setSearch}
            placeholder={t('myDevices.search')}
            disabled={!page?.unfiltered}
          />
        </Toolbar>
      )}
      <QueryView
        query={query}
        fill={false}
        skeletonRows={2}
        isEmpty={(p) => p.unfiltered === 0}
        empty={
          <EmptyState
            bordered
            icon={<Laptop />}
            title={t('myDevices.empty.title')}
            description={t('myDevices.empty.description')}
          />
        }
      >
        {() => (
          <DataTable
            caption={t('nav.myDevices')}
            columns={deviceColumns(now)}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={query.refreshing}
            rowKey={(d) => d.id}
            onRowClick={setViewing}
            rowLabel={(d) => t('devices.details.open', { name: d.name })}
            empty={<EmptyState kind="filtered" onResetFilter={table.reset} />}
          />
        )}
      </QueryView>
      <GuidePanel
        fill={!empty}
        title={t('myDevices.guide.title')}
        subtitle={t('myDevices.guide.subtitle')}
        steps={[
          {
            icon: LogIn,
            title: t('myDevices.guide.signIn.title'),
            text: t('myDevices.guide.signIn.text'),
          },
          {
            icon: UserCheck,
            title: t('myDevices.guide.approve.title'),
            text: t('myDevices.guide.approve.text'),
          },
          {
            icon: BadgeCheck,
            title: t('myDevices.guide.cert.title'),
            text: t('myDevices.guide.cert.text'),
          },
        ]}
      />
      <DeviceSheet device={viewing} now={now} onClose={() => setViewing(undefined)} />
    </Page>
  );
}

/** What the table shortens: the whole fingerprint, both dates, the id. */
function DeviceSheet({
  device,
  member,
  showMember = false,
  now,
  onClose,
}: {
  device: Device | undefined;
  member?: Member;
  /** The administrator's list: whose device it is. */
  showMember?: boolean;
  now: number;
  onClose: () => void;
}) {
  return (
    <Dialog open={device !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        {device && (
          <>
            <DialogHeader>
              <DialogTitle>{device.name}</DialogTitle>
              <DialogDescription>{platformLabel(device.platform)}</DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <DetailsList
                layout="rows"
                items={[
                  {
                    label: t('devices.col.status'),
                    value: <DeviceStatusBadge status={device.status} />,
                  },
                  showMember && {
                    label: t('devices.col.member'),
                    value: member ? (
                      <>
                        {member.displayName}{' '}
                        <span className="font-mono text-xs text-muted-foreground">
                          {member.login}
                        </span>
                      </>
                    ) : (
                      <span className="font-mono text-mono">{device.memberId}</span>
                    ),
                  },
                  {
                    label: t('devices.col.created'),
                    value: (
                      <time title={formatAgo(device.createdAt, now)}>
                        {formatTime(device.createdAt)}
                      </time>
                    ),
                  },
                  {
                    label: t('devices.col.lastCertificate'),
                    value:
                      device.lastCertificateAt === null ? (
                        t('devices.cert.none')
                      ) : (
                        <time title={formatAgo(device.lastCertificateAt, now)}>
                          {formatTime(device.lastCertificateAt)}
                        </time>
                      ),
                  },
                  { label: t('members.details.id'), value: device.id, mono: true },
                ]}
              />
              <div className="flex flex-col gap-1.5">
                <p className="text-xs leading-4 text-muted-foreground">
                  {t('devices.col.fingerprint')}
                </p>
                <CodeBlock value={device.fingerprint} copyLabel={t('devices.copyFingerprint')} />
              </div>
            </DialogBody>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
