import { useMemo, useState } from 'react';
import { Check, Laptop, PowerOff } from 'lucide-react';
import type { Device, DeviceStatus, Member } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { DeviceStatusBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CopyIconButton } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Page, QueryView } from '../components/page';
import { hasMessage, t, type MessageKey } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

type StatusFilter = 'all' | DeviceStatus;
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'pending', 'active', 'disabled'];

function platformLabel(platform: string): string {
  const key = `device.platform.${platform}`;
  return hasMessage(key) ? t(key) : platform;
}

function deviceColumns(now: number, owner?: (d: Device) => Member | undefined): Column<Device>[] {
  const columns: Column<Device>[] = [
    {
      id: 'name',
      header: t('devices.col.name'),
      cell: (d) => (
        <div className="min-w-0">
          <p className="truncate font-medium">{d.name}</p>
          <p className="text-caption text-muted-foreground">{platformLabel(d.platform)}</p>
        </div>
      ),
    },
  ];
  if (owner) {
    columns.push({
      id: 'member',
      header: t('devices.col.member'),
      cell: (d) => owner(d)?.login ?? <span className="font-mono text-mono">{d.memberId}</span>,
    });
  }
  columns.push(
    {
      id: 'status',
      header: t('devices.col.status'),
      cell: (d) => <DeviceStatusBadge status={d.status} />,
    },
    {
      id: 'fingerprint',
      header: t('devices.col.fingerprint'),
      cell: (d) => (
        <span className="inline-flex max-w-72 items-center gap-1">
          <span className="truncate font-mono text-mono" title={d.fingerprint}>
            {d.fingerprint}
          </span>
          <CopyIconButton value={d.fingerprint} label={t('devices.copyFingerprint')} />
        </span>
      ),
    },
    {
      id: 'created',
      header: t('devices.col.created'),
      cell: (d) => <time title={formatTime(d.createdAt)}>{formatAgo(d.createdAt, now)}</time>,
    },
    {
      id: 'cert',
      header: t('devices.col.lastCertificate'),
      cell: (d) => (
        <time title={formatTime(d.lastCertificateAt)}>{formatAgo(d.lastCertificateAt, now)}</time>
      ),
    },
  );
  return columns;
}

export function DevicesScreen() {
  const api = useApi();
  const query = useQuery(async () => {
    const [devices, members] = await Promise.all([api.listDevices(), api.listMembers()]);
    return { devices, members };
  }, 'devices');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [disabling, setDisabling] = useState<Device>();
  const action = useAction();
  const now = nowUnix();

  const members = query.data?.members;
  const owner = (d: Device) => members?.find((m) => m.id === d.memberId);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (query.data?.devices ?? []).filter((d) => {
      if (status !== 'all' && d.status !== status) return false;
      if (!q) return true;
      const login = query.data?.members.find((m) => m.id === d.memberId)?.login ?? '';
      return [d.name, d.platform, d.fingerprint, login].some((v) => v.toLowerCase().includes(q));
    });
  }, [query.data, search, status]);
  const pending = query.data?.devices.filter((d) => d.status === 'pending').length ?? 0;

  const columns: Column<Device>[] = [
    ...deviceColumns(now, owner),
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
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

  const filteredOut = search !== '' || status !== 'all';
  return (
    <Page
      title={t('nav.devices')}
      subtitle={pending ? t('devices.subtitle.pending', { n: pending }) : t('devices.subtitle')}
      actions={
        <>
          <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <SelectTrigger className="w-44" aria-label={t('devices.col.status')}>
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
          <SearchInput value={search} onValueChange={setSearch} className="w-56" />
        </>
      }
    >
      <QueryView
        query={query}
        isEmpty={() => filtered.length === 0}
        empty={
          filteredOut ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => {
                setSearch('');
                setStatus('all');
              }}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
              icon={<Laptop />}
              title={t('devices.empty.title')}
              description={t('devices.empty.description')}
            />
          )
        }
      >
        {() => (
          <DataTable
            caption={t('nav.devices')}
            columns={columns}
            rows={filtered}
            rowKey={(d) => d.id}
          />
        )}
      </QueryView>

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
  const query = useQuery(() => api.myDevices(), 'my-devices');
  const now = nowUnix();
  return (
    <Page title={t('nav.myDevices')} subtitle={t('myDevices.subtitle')}>
      <QueryView
        query={query}
        isEmpty={(devices) => devices.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<Laptop />}
            title={t('myDevices.empty.title')}
            description={t('myDevices.empty.description')}
          />
        }
      >
        {(devices) => (
          <>
            {devices.some((d) => d.status === 'pending') && (
              <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body">
                {t('myDevices.pendingNote')}
              </p>
            )}
            <DataTable
              caption={t('nav.myDevices')}
              columns={deviceColumns(now)}
              rows={devices}
              rowKey={(d) => d.id}
            />
          </>
        )}
      </QueryView>
    </Page>
  );
}
