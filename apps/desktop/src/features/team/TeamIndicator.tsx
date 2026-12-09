import { openAuxWindow } from '../../app/auxWindows';
import { describeError } from '../../ipc/errors';
import { t, type MessageKey } from '../../shared/i18n';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { inTeam, teamHealth, useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { formatTeamTime } from './format';
import { HEALTH_STATUS } from './health';

/**
 * The team state, always in sight while the installation is in a space: one
 * quiet row above the sidebar's footer — the space's name and a word about
 * the state (подключено / сертификат скоро истечёт / нужен вход / офлайн…),
 * and, from phase 2, how many requests await this member's decision (a
 * count) and the access grants in force (in its label). Opens Настройки →
 * Аккаунт. Nothing at all in the personal mode.
 */
export function TeamIndicator() {
  const status = useTeam((s) => s.status);
  if (!status || !inTeam(status)) return null;
  const health = teamHealth(status);
  const space = status.space?.spaceName ?? t('team.title');
  const word = t(`team.health.${health}` as MessageKey);
  const signedIn = status.state === 'signedIn';
  const awaiting =
    signedIn && status.capabilities?.approveAccess ? (status.access?.awaitingMyDecision ?? 0) : 0;
  const grants = signedIn ? (status.access?.activeGrants ?? 0) : 0;
  const nextEnd = status.access?.nextGrantEnd ?? null;
  const label = [
    t('team.indicator.label', { space, status: word }),
    awaiting > 0 ? t('team.indicator.awaiting', { count: awaiting }) : '',
    grants > 0 && nextEnd !== null
      ? t('team.indicator.grants', { count: grants, time: formatTeamTime(nextEnd) })
      : '',
  ]
    .filter(Boolean)
    .join('; ');
  return (
    <button
      type="button"
      data-slot="team-indicator"
      data-health={health}
      aria-label={label}
      title={label}
      onClick={() =>
        void openAuxWindow('settings', 'account').catch((e: unknown) =>
          toast.error(describeError(e)),
        )
      }
      className="flex h-(--h-sidebar-row) w-full shrink-0 items-center gap-2 border-t border-border px-(--pad-x) text-left text-xs text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <StatusIndicator status={HEALTH_STATUS[health]} title={word} />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{space}</span>
      {health !== 'ok' && <span className="max-w-1/2 shrink-0 truncate">{word}</span>}
      {awaiting > 0 && (
        <span
          aria-hidden
          data-testid="team-awaiting"
          className="shrink-0 rounded-sm bg-primary px-1.5 text-caption font-semibold text-primary-foreground tabular-nums"
        >
          {awaiting}
        </span>
      )}
    </button>
  );
}
