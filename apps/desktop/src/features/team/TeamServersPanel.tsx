import { useMemo, useState, type ReactNode } from 'react';
import {
  CircleDot,
  Clock,
  LogIn,
  MoreHorizontal,
  RefreshCw,
  Server,
  ShieldOff,
  Waypoints,
  WifiOff,
  Wrench,
} from 'lucide-react';
import type { TeamStatus } from '@jafari-terminal/shared-types';
import type { AccessibleServer } from '@jafari-terminal/shared-types/team';

import { belowElement, contextMenuHandlers, showContextMenu } from '../../app/contextMenu';
import { Button, IconButton } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { ListRow } from '../../shared/ui/list-row';
import { LoadingState } from '../../shared/ui/loading-state';
import { Panel } from '../../shared/ui/panel';
import { SearchInput } from '../../shared/ui/search-input';
import { teamConnectBlock, useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { EnvironmentBadge } from '../server/environment';
import { groupTeamServers } from './catalog';
import { connectTeamServer, gatewayActionLabel, teamServerMenu } from './connect';
import { describeTeamError } from './errors';
import { formatTeamTime } from './format';
import { accessLabel, recordedHint, serverAccess } from './gateway';
import { defaultOsUser, teamAddress, teamEnvironment } from './ids';
import { canPrepareServers, openPrepare } from './prepare';
import { openTeamSignIn } from './ui';

/**
 * «Команда»: the servers of the team space the member may use — a separate,
 * read-only source next to the personal servers (the space's administrators
 * keep the catalog). By server group, with the same environment badges as
 * personal servers, a search, and every state said in words: loading, empty,
 * a failed sync, offline with the saved list, the session ended, the device
 * waiting for approval. Connecting opens an ordinary session tab.
 */
export function TeamServersPanel({ className }: { className?: string }) {
  const status = useTeam((s) => s.status);
  const catalog = useTeam((s) => s.catalog);
  const phase = useTeam((s) => s.catalogPhase);
  const error = useTeam((s) => s.catalogError);
  const syncing = useTeam((s) => s.syncing);
  const [filter, setFilter] = useState('');
  const servers = catalog?.servers;
  const groups = useMemo(() => groupTeamServers(servers ?? [], filter), [servers, filter]);
  if (!status || status.mode !== 'team') return null;

  const signedIn = status.state === 'signedIn';
  const device = status.device?.status;
  const blocked = teamConnectBlock(status);
  const total = servers?.length ?? 0;

  const refresh = async () => {
    await useTeam.getState().loadCatalog(true);
    const failed = useTeam.getState().catalogError;
    if (failed) toast.error(describeError(failed));
    else toast.success(t('team.servers.refreshed'));
  };

  let body: ReactNode;
  if (!signedIn) {
    body = (
      <EmptyState
        icon={<LogIn />}
        title={t('team.account.needsSignIn.title')}
        description={
          status.lastError?.code === 'team.device_mismatch'
            ? t('team.account.mismatch.hint')
            : t('team.account.needsSignIn.hint')
        }
        action={<Button onClick={openTeamSignIn}>{t('team.signIn.again')}</Button>}
      />
    );
  } else if (device === 'pending') {
    body = (
      <EmptyState
        icon={<Clock />}
        title={t('team.signIn.pending.title')}
        description={t('team.signIn.pending.hint', { space: status.space?.spaceName ?? '' })}
        action={<CheckDevice />}
      />
    );
  } else if (device === 'disabled') {
    body = (
      <EmptyState
        icon={<ShieldOff />}
        title={t('team.account.disabled.title')}
        description={t('team.account.disabled.hint')}
      />
    );
  } else if (!catalog && phase === 'error') {
    body = (
      <ErrorState
        title={t('team.servers.error.title')}
        message={error ? describeError(error) : undefined}
        onRetry={() => void useTeam.getState().loadCatalog(true)}
        retrying={syncing}
      />
    );
  } else if (!catalog) {
    body = <LoadingState variant="block" label={t('team.servers.loading')} />;
  } else if (total === 0) {
    body = (
      <EmptyState
        icon={<Server />}
        title={t('team.servers.empty.title')}
        description={t('team.servers.empty.hint')}
      />
    );
  } else if (groups.length === 0) {
    body = <EmptyState kind="filtered" onResetFilter={() => setFilter('')} />;
  } else {
    body = (
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="team-server-list">
        {groups.map((g) => (
          <section key={g.name ?? ''} aria-label={g.name ?? t('team.servers.noGroup')}>
            <h4 className="flex h-(--table-row-height) items-center gap-2 px-(--pad-x) text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <span className="min-w-0 truncate">{g.name ?? t('team.servers.noGroup')}</span>
              <span aria-hidden className="font-normal tabular-nums">
                {g.servers.length}
              </span>
            </h4>
            <ul>
              {g.servers.map((s) => (
                <li key={s.id}>
                  <TeamServerRow server={s} disabled={blocked !== null} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    );
  }

  const showList = signedIn && device === 'active' && !!catalog;
  return (
    <Panel
      aria-label={t('team.servers.title')}
      className={className}
      title={t('team.servers.title')}
      description={status.space?.spaceName}
      actions={
        signedIn && (
          <>
            {/* Owner and administrator only: the Team Server refuses anyone else. */}
            {canPrepareServers(status) && (
              <Button
                icon={<Wrench size={16} />}
                title={t('team.prepare.hint')}
                onClick={() => openPrepare()}
              >
                {t('team.prepare.action')}
              </Button>
            )}
            <Button icon={<RefreshCw size={16} />} busy={syncing} onClick={() => void refresh()}>
              {t('team.servers.refresh')}
            </Button>
          </>
        )
      }
      toolbar={
        showList && total > 0 ? (
          <div className="px-(--pad-x) py-1">
            <SearchInput
              aria-label={t('team.servers.search')}
              placeholder={t('team.servers.searchPlaceholder')}
              value={filter}
              onValueChange={setFilter}
            />
          </div>
        ) : undefined
      }
      footer={
        showList ? (
          <>
            <span>{t('team.servers.count', { count: total })}</span>
            <span className="min-w-0 truncate">{t('team.servers.readOnly')}</span>
          </>
        ) : undefined
      }
    >
      {showList && <Notices status={status} syncedAt={catalog?.syncedAt ?? null} />}
      {body}
    </Panel>
  );
}

/** What stands between the person and a connection right now, said above the list. */
function Notices({ status, syncedAt }: { status: TeamStatus; syncedAt: number | null }) {
  const error = useTeam((s) => s.catalogError);
  const blocked = teamConnectBlock(status);
  const lines: { key: string; tone: 'warning' | 'error'; text: string }[] = [];
  if (blocked)
    lines.push({
      key: 'blocked',
      tone: 'error',
      text: describeTeamError({ code: blocked }) ?? blocked,
    });
  else if (status.online === false)
    lines.push({
      key: 'offline',
      tone: 'warning',
      text: syncedAt
        ? t('team.servers.offline', { time: formatTeamTime(syncedAt) })
        : t('team.servers.offlineNoTime'),
    });
  // A failed refresh with the saved list still on screen (offline says it already).
  if (error && status.online !== false && !blocked)
    lines.push({ key: 'error', tone: 'error', text: describeError(error) });
  if (lines.length === 0) return null;
  return (
    <div className="shrink-0">
      {lines.map((l) => (
        <p
          key={l.key}
          role={l.tone === 'error' ? 'alert' : 'status'}
          className={cn(
            'flex items-center gap-2 border-b px-(--pad-x) py-2 text-body',
            l.tone === 'error'
              ? 'border-destructive/50 bg-destructive/10'
              : 'border-warning/40 bg-warning/10',
          )}
        >
          <WifiOff size={16} aria-hidden className="shrink-0 text-muted-foreground" />
          <span className="min-w-0">{l.text}</span>
        </p>
      ))}
    </div>
  );
}

function CheckDevice() {
  const syncing = useTeam((s) => s.syncing);
  return (
    <Button
      busy={syncing}
      onClick={() =>
        useTeam
          .getState()
          .sync()
          .then(
            (next) => {
              if (next.device?.status === 'pending') toast.info(t('team.signIn.pending.still'));
            },
            (e: unknown) => toast.error(describeError(e)),
          )
      }
    >
      {t('team.signIn.pending.check')}
    </Button>
  );
}

function TeamServerRow({ server, disabled }: { server: AccessibleServer; disabled: boolean }) {
  const menu = () => teamServerMenu(server);
  const address = teamAddress(server);
  const user = defaultOsUser(server);
  const access = serverAccess(server);
  const via = accessLabel(access);
  const noUsers = server.osUsers.length === 0;
  return (
    <ListRow
      tabIndex={0}
      data-server={server.id}
      aria-label={[
        t('team.servers.row', { name: server.name, host: address }),
        via,
        server.recorded ? recordedHint(server) : null,
      ]
        .filter(Boolean)
        .join('. ')}
      icon={<Server />}
      onDoubleClick={() => void connectTeamServer(server)}
      {...contextMenuHandlers(menu)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          void connectTeamServer(server);
          return;
        }
        contextMenuHandlers(menu).onKeyDown(e);
      }}
      trailing={
        <>
          {/* Reachable both ways: «Подключить» goes directly, this one through the gateway.
              A gateway-only server has the one button — the core never dials it directly. */}
          {access === 'both' && (
            <Button
              disabled={disabled || noUsers}
              title={t('team.gateway.connectHint')}
              aria-label={`${gatewayActionLabel(server)}: ${server.name}`}
              onClick={() => void connectTeamServer(server, undefined, 'gateway')}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {gatewayActionLabel(server)}
            </Button>
          )}
          <Button
            disabled={disabled || noUsers}
            title={
              noUsers
                ? t('team.servers.noUsers')
                : access === 'gateway'
                  ? t('team.gateway.onlyHint')
                  : undefined
            }
            aria-label={`${t('team.servers.connect')}: ${server.name}`}
            onClick={() => void connectTeamServer(server)}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {t('team.servers.connect')}
          </Button>
          <IconButton
            label={`${t('team.servers.actions')}: ${server.name}`}
            icon={<MoreHorizontal />}
            onClick={(e) =>
              void showContextMenu(menu(), belowElement(e.currentTarget), e.currentTarget)
            }
            onDoubleClick={(e) => e.stopPropagation()}
          />
        </>
      }
    >
      <span className="min-w-0 truncate font-medium text-foreground" title={server.name}>
        {server.name}
      </span>
      <EnvironmentBadge env={teamEnvironment(server.environment)} />
      {via && (
        <Badge
          variant="secondary"
          className="shrink-0"
          data-access={access}
          title={t(`team.gateway.details.${access}`)}
        >
          <Waypoints aria-hidden className="size-3.5" />
          {via}
        </Badge>
      )}
      {server.recorded && (
        <Badge
          variant="warning"
          className="shrink-0"
          data-recorded
          title={recordedHint(server)}
        >
          <CircleDot aria-hidden className="size-3.5" />
          {t('team.gateway.recorded')}
        </Badge>
      )}
      <span
        className="min-w-0 truncate font-mono text-caption text-muted-foreground"
        data-selectable
      >
        {address}
      </span>
      <span
        className="ml-auto min-w-0 truncate text-caption text-muted-foreground"
        title={`${t('team.servers.users')}: ${server.osUsers.join(', ')}`}
      >
        {user ?? server.osUsers.join(', ')}
      </span>
    </ListRow>
  );
}
