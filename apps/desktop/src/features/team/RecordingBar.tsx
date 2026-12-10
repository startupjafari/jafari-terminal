import { CircleDot, Waypoints } from 'lucide-react';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { useTeam } from '../../stores/team';
import { sessionGateway, sftpBlocked } from './gateway';

/**
 * The line above a terminal whose session goes through the team's gateway and
 * is recorded («Сессия записывается»), or cannot move files. It stays for the
 * whole session — connecting, connected, reconnecting — and cannot be
 * dismissed: a person must be able to see at any moment that what the
 * terminal shows is being kept.
 *
 * It says only what the core reports (`SessionKind.teamRecorded`): the output
 * is recorded. Whether keystrokes are recorded too is the space owner's
 * setting, which the core does not pass on — so nothing is claimed about it.
 */
export function TeamRecordingBar({ session }: { session: SessionInfo }) {
  const catalog = useTeam((s) => s.catalog);
  const via = sessionGateway(session);
  if (!via) return null;
  const noFiles = sftpBlocked(session, catalog);
  if (!via.recorded && !noFiles) return null;
  const through = via.gateway
    ? t('team.gateway.session.via', { gateway: via.gateway })
    : t('team.gateway.session.viaUnnamed');
  return (
    <div
      role="status"
      data-testid="team-recording"
      data-recorded={via.recorded || undefined}
      title={via.recorded ? t('team.gateway.session.recordedHint') : undefined}
      className={cn(
        'flex min-h-(--h-xs) shrink-0 items-center gap-2 border-b px-(--pad-x) py-0.5 text-caption',
        via.recorded
          ? 'border-warning/40 bg-warning/10 text-foreground'
          : 'border-border bg-card text-muted-foreground',
      )}
    >
      {via.recorded ? (
        <CircleDot size={14} aria-hidden className="shrink-0 text-warning" />
      ) : (
        <Waypoints size={14} aria-hidden className="shrink-0" />
      )}
      {via.recorded && (
        <span className="shrink-0 font-medium">{t('team.gateway.session.recorded')}</span>
      )}
      <span className="min-w-0 truncate">
        {via.recorded ? `${through} · ${t('team.gateway.session.recordedWhat')}` : through}
        {noFiles && ` · ${t('team.gateway.session.noFiles')}`}
      </span>
    </div>
  );
}

/** «через шлюз «gw-1», сессия записывается» for a session's details; '' for a direct one. */
export function sessionGatewayText(session: SessionInfo | undefined | null): string {
  const via = sessionGateway(session);
  if (!via) return '';
  const through = via.gateway
    ? t('team.gateway.session.via', { gateway: via.gateway })
    : t('team.gateway.session.viaUnnamed');
  return via.recorded ? `${through}, ${t('team.gateway.session.recordedShort')}` : through;
}
