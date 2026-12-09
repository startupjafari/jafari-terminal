import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import type {
  SshProfile,
  TunnelProfile,
  TunnelState,
  TunnelStatus,
  TunnelType,
} from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { describeError } from '../../ipc/errors';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../shared/ui/toolbar';
import { useProfiles } from '../../stores/profiles';
import { toast } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { useUi } from '../../stores/ui';
import { formatSize } from '../files/format';
import {
  removeTunnel,
  removeTunnels,
  startTunnel,
  stopTunnel,
  tunnelActive,
  tunnelsMenu,
} from './commands';
import { editTunnel } from './editors';
import { privilegedPortHint } from './TunnelDialog';
import { DetailsSplit } from '../../shared/ui/details-split';
// ── st4b: tunnel manager (ТЗ §22) ──
import { t as tr } from '../../shared/i18n';
import { TunnelRoute } from './TunnelRoute';
import { formatUptime } from './tunnelRouteModel';
// ── end st4b ──

export const KIND_LABEL: Record<TunnelType, string> = {
  local: 'Local (L)',
  remote: 'Remote (R)',
  dynamic: 'SOCKS5 (D)',
};

/**
 * How a tunnel's state reads, its `StatusIndicator` mark (shape + colour) and the
 * legacy dot class (the sidebar still draws dots).
 */
export const TUNNEL_STATE: Record<TunnelState, { label: string; status: Status; dot: string }> = {
  stopped: { label: 'остановлен', status: 'stopped', dot: 'bg-muted-foreground/50' },
  starting: { label: 'запуск…', status: 'connecting', dot: 'bg-warning' },
  running: { label: 'работает', status: 'ok', dot: 'bg-success' },
  reconnecting: { label: 'переподключение…', status: 'connecting', dot: 'bg-warning' },
  error: { label: 'ошибка', status: 'error', dot: 'bg-destructive' },
};

export function describeTunnel(t: TunnelProfile): string {
  const bind = `${t.bindHost}:${t.bindPort || 'авто'}`;
  if (t.kind === 'local') return `${bind} → ${t.targetHost}:${t.targetPort} (через сервер)`;
  if (t.kind === 'remote')
    return `сервер ${bind} → ${t.targetHost}:${t.targetPort} (на этом компьютере)`;
  return `SOCKS5 на ${bind}`;
}

/** A tunnel's last error for people, with the usual way out of a refused low port. */
export function describeTunnelError(t: TunnelProfile, error: NonNullable<TunnelStatus['error']>) {
  const text = describeError(error);
  const hint = privilegedPortHint(t.kind, t.bindPort);
  if (error.code === 'tunnel.bind_failed' && hint)
    return `${text}. ${hint} — выберите порт от 1024.`;
  return text;
}

const tunnelId = (t: TunnelProfile) => t.id;
const BY_NAME = { column: 'name', direction: 'asc' } as const;

function stateOf(statuses: Record<string, TunnelStatus>, id: string): TunnelState {
  return statuses[id]?.state ?? 'stopped';
}

function tunnelColumns(
  statuses: Record<string, TunnelStatus>,
  profileName: (id: string) => string,
): DataTableColumn<TunnelProfile>[] {
  return [
    {
      id: 'name',
      header: 'Имя',
      width: 160,
      minWidth: 80,
      grow: true,
      maxWidth: 320,
      pinned: true,
      className: 'font-medium',
      sortValue: (t) => t.name,
      cell: (t) => t.name,
    },
    {
      id: 'kind',
      header: 'Тип',
      width: 110,
      className: 'text-muted-foreground',
      sortValue: (t) => KIND_LABEL[t.kind],
      cell: (t) => KIND_LABEL[t.kind],
    },
    {
      id: 'server',
      header: 'Сервер',
      width: 140,
      sortValue: (t) => profileName(t.profileId),
      cell: (t) => profileName(t.profileId),
    },
    {
      id: 'route',
      header: 'Маршрут',
      width: 280,
      grow: 0.5,
      maxWidth: 480,
      selectable: true,
      className: 'font-mono text-mono text-muted-foreground',
      sortValue: describeTunnel,
      cellTitle: describeTunnel,
      cell: describeTunnel,
    },
    {
      id: 'state',
      header: 'Состояние',
      width: 190,
      sortValue: (t) => TUNNEL_STATE[stateOf(statuses, t.id)].label,
      cellTitle: (t) => {
        const st = statuses[t.id];
        return st?.state === 'error' && st.error ? describeTunnelError(t, st.error) : undefined;
      },
      cell: (t) => {
        const st = statuses[t.id];
        const state = stateOf(statuses, t.id);
        return (
          <StatusIndicator
            status={TUNNEL_STATE[state].status}
            label={
              <>
                {TUNNEL_STATE[state].label}
                {state === 'running' && st?.listening && (
                  <span className="font-mono text-mono text-muted-foreground">
                    {' '}
                    · {st.listening}
                  </span>
                )}
              </>
            }
          />
        );
      },
    },
    {
      id: 'traffic',
      header: 'Трафик',
      width: 150,
      align: 'end',
      optional: true,
      className: 'text-muted-foreground tabular-nums',
      // Not running: no traffic to compare — «—», last in either direction.
      sortValue: (t) => {
        const st = statuses[t.id];
        return st?.state === 'running' ? st.stats.bytesIn + st.stats.bytesOut : null;
      },
      cell: (t) => {
        const st = statuses[t.id];
        if (st?.state !== 'running') return '—';
        return `↑ ${formatSize(st.stats.bytesOut)} ↓ ${formatSize(st.stats.bytesIn)}`;
      },
    },
  ];
}

/**
 * Port forwarding through SSH: a table of tunnels (Enter or a double click
 * starts the selected ones; Delete removes them) and, under it, the selected
 * tunnel's state, counters and last error. Each tunnel keeps its own SSH
 * connection and reconnects when it drops.
 */
export function TunnelsView() {
  const { tunnels, statuses, load } = useTunnels();
  const profiles = useProfiles((s) => s.profiles);
  const focused = useUi((s) => s.selectedTunnel);
  const [own, setSelected] = useState<string[]>([]);
  // Picked in the sidebar: becomes the selection here.
  const selected = focused && !own.includes(focused) ? [focused] : own;

  // The first load: the table's skeleton until it answers, an error with a retry
  // when it fails and nothing is shown yet (a failed refresh keeps the rows).
  const [phase, setPhase] = useState<'loading' | 'ready' | { error: string }>('loading');
  const reload = useCallback(
    () =>
      load().then(
        () => setPhase('ready'),
        (e: unknown) => {
          toast.error(describeError(e));
          setPhase({ error: describeError(e) });
        },
      ),
    [load],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const columns = useMemo(() => {
    const names = new Map(profiles.map((p) => [p.id, p.name]));
    return tunnelColumns(statuses, (id) => names.get(id) ?? '—');
  }, [statuses, profiles]);
  // The details follow the selection: the focused tunnel while it is selected.
  const current =
    focused && selected.includes(focused) ? (tunnels.find((t) => t.id === focused) ?? null) : null;

  return (
    <>
      <PageHeader
        title="Туннели"
        subtitle="Перенаправление портов через SSH"
        actions={
          <Button
            variant="primary"
            icon={<Plus className="size-(--icon)" />}
            disabled={profiles.length === 0}
            onClick={() => editTunnel('new')}
          >
            Туннель
          </Button>
        }
      />
      <PanelLayout>
        {tunnels.length === 0 && typeof phase === 'object' ? (
          <Panel className="flex-1">
            <ErrorState
              title={tr('ui4.net.tunnels.loadFailed')}
              message={phase.error}
              onRetry={() => {
                setPhase('loading');
                void reload();
              }}
            />
          </Panel>
        ) : tunnels.length === 0 && phase === 'ready' ? (
          <Panel className="flex-1">
            <EmptyState
              icon={<ArrowLeftRight />}
              title={profiles.length === 0 ? 'Сначала добавьте SSH-сервер' : 'Туннелей пока нет'}
              description="Туннель пробрасывает порт через SSH: база данных за сервером становится доступной на 127.0.0.1, или сервер получает прокси SOCKS5."
              action={
                profiles.length > 0 ? (
                  <Button
                    variant="primary"
                    icon={<Plus className="size-(--icon)" />}
                    onClick={() => editTunnel('new')}
                  >
                    {tr('ui3.modules.tunnels.add')}
                  </Button>
                ) : undefined
              }
            />
          </Panel>
        ) : (
          <DetailsSplit
            direction="vertical"
            id="tunnels.details"
            defaultSize={220}
            minSize={140}
            minOtherSize={140}
            label={tr('ui3.modules.tunnels.resizeDetails')}
            details={
              current && (
                <TunnelDetails
                  tunnel={current}
                  status={statuses[current.id]}
                  // ── st4b ──
                  server={profiles.find((p) => p.id === current.profileId)}
                  profiles={profiles}
                  // ── end st4b ──
                />
              )
            }
          >
            <Panel aria-label="Туннели" className="min-h-0 flex-1">
              <DataTable
                className="min-h-0 flex-1"
                label="Туннели"
                tableId="tunnels"
                rows={tunnels}
                loading={tunnels.length === 0 && phase === 'loading'}
                columns={columns}
                getRowId={tunnelId}
                defaultSort={BY_NAME}
                selected={selected}
                focused={focused}
                onSelectionChange={(next, focus) => {
                  setSelected(next);
                  // The sidebar follows a selected tunnel; a cleared selection
                  // clears it too (else it would select the row again).
                  useUi
                    .getState()
                    .selectTunnel(focus && next.includes(focus) ? focus : (next[0] ?? null));
                }}
                typeahead={(t) => t.name}
                onActivate={(rows) => {
                  for (const t of rows) if (!tunnelActive(t.id)) void startTunnel(t);
                }}
                onDelete={(rows) => void removeTunnels(rows)}
                contextMenu={tunnelsMenu}
              />
            </Panel>
          </DetailsSplit>
        )}
      </PanelLayout>
    </>
  );
}

/** The selected tunnel: what it does, how it is doing, and its commands. */
function TunnelDetails({
  tunnel: t,
  status: st,
  server,
  profiles,
}: {
  tunnel: TunnelProfile;
  status?: TunnelStatus;
  server?: SshProfile;
  profiles: readonly SshProfile[];
}) {
  // ── st4b: route and uptime ──
  const jump = server?.jumpProfileId
    ? profiles.find((p) => p.id === server.jumpProfileId)
    : undefined;
  const [now, setNow] = useState(() => Date.now());
  const since = st?.state === 'running' ? st.runningSince : null;
  useEffect(() => {
    if (since == null) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [since]);
  // ── end st4b ──
  const state = st?.state ?? 'stopped';
  const active = state !== 'stopped' && state !== 'error';
  const actions: ToolbarAction[] = [
    active
      ? {
          id: 'stop',
          label: 'Остановить',
          icon: <Square className="size-(--icon)" />,
          pinned: true,
          onSelect: () => void stopTunnel(t),
        }
      : {
          id: 'start',
          label: 'Запустить',
          icon: <Play className="size-(--icon)" />,
          variant: 'primary',
          pinned: true,
          onSelect: () => void startTunnel(t),
        },
    {
      id: 'edit',
      label: 'Изменить…',
      icon: <Pencil className="size-(--icon)" />,
      disabled: active,
      onSelect: () => editTunnel(t),
    },
    {
      id: 'delete',
      label: 'Удалить',
      icon: <Trash2 className="size-(--icon)" />,
      variant: 'danger',
      separatorBefore: true,
      onSelect: () => void removeTunnel(t),
    },
  ];
  return (
    <Panel
      aria-label={`Туннель «${t.name}»`}
      className="min-h-0 flex-1"
      bodyClassName="gap-2 overflow-y-auto p-3"
      toolbar={
        <Toolbar label={tr('ui3.modules.tunnels.actions', { name: t.name })} bordered={false}>
          <div className="flex min-w-0 shrink flex-col">
            <p className="truncate text-body font-medium">{t.name}</p>
            <p className="truncate font-mono text-mono text-muted-foreground">
              {describeTunnel(t)}
            </p>
          </div>
          <span role="status" className="flex min-w-0 shrink-0 items-center text-caption">
            <StatusIndicator
              status={TUNNEL_STATE[state].status}
              label={
                <>
                  {TUNNEL_STATE[state].label}
                  {st?.listening && state === 'running' && (
                    <span className="font-mono text-muted-foreground"> · {st.listening}</span>
                  )}
                </>
              }
            />
          </span>
          <ToolbarActions align="end" actions={actions} className="min-w-(--h-md)" />
        </Toolbar>
      }
    >
      {/* ── st4b ── */}
      <TunnelRoute tunnel={t} server={server} jump={jump} />
      {st && (since != null || st.reconnects > 0) && (
        <p className="text-caption text-muted-foreground tabular-nums">
          {since != null && tr('tun.uptime', { time: formatUptime(now - since) })}
          {since != null && st.reconnects > 0 && ' · '}
          {st.reconnects > 0 && tr('tun.reconnects', { n: st.reconnects })}
        </p>
      )}
      {/* ── end st4b ── */}
      {state === 'running' && st && (
        <p className="text-caption text-muted-foreground tabular-nums">
          соединений: {st.stats.active} активных / {st.stats.total} всего
          {st.stats.failed > 0 && ` · отказов ${st.stats.failed}`} · ↑{' '}
          {formatSize(st.stats.bytesOut)} ↓ {formatSize(st.stats.bytesIn)}
        </p>
      )}
      {state === 'error' && st?.error && (
        <ErrorState
          variant="inline"
          title={tr('ui3.modules.tunnels.failed')}
          message={describeTunnelError(t, st.error)}
        />
      )}
    </Panel>
  );
}
