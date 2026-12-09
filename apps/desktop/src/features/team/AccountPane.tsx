import { useState } from 'react';
import { LogIn, LogOut, RefreshCw, RotateCw } from 'lucide-react';
import type { TeamStatus } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { describeError } from '../../ipc/errors';
import { t, type MessageKey } from '../../shared/i18n';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { inTeam, teamHealth, useTeam, useTeamSync } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { GroupBlock, Row, Section } from '../settings/SettingsView';
import { formatTeamTime } from './format';
import { TeamAdminButton } from './AdminButton';
import { HEALTH_STATUS } from './health';
import { forgetOsUsers } from './ids';
import { TeamSignInDialog } from './TeamSignInDialog';
import { openTeamSignIn } from './ui';

const fail = (e: unknown) => toast.error(describeError(e));

/**
 * Настройки → «Аккаунт»: the mode — without an account or in a team — and,
 * in a team, who the person is there, the device, the short-lived certificate,
 * the sync and signing out. Reads the core's `TeamStatus` and follows its
 * events itself: the Settings window has its own copy of the stores.
 */
export function AccountPane() {
  useTeamSync(fail);
  const status = useTeam((s) => s.status);
  const team = inTeam(status);
  return (
    <>
      <Section title={t('team.account.sectionMode')} subtitle={t('team.account.sectionModeHint')}>
        <Row
          id="teamMode"
          label={t('team.account.mode')}
          hint={
            !team
              ? t('team.account.mode.personalHint')
              : status!.personalServersAllowed
                ? t('team.account.mode.teamHint')
                : t('team.account.mode.teamOnlyHint')
          }
        >
          <span className="text-body font-medium text-foreground" data-testid="team-mode">
            {team ? t('team.mode.team') : t('team.mode.personal')}
          </span>
        </Row>
        <Row
          id="teamAccount"
          label={t('team.account.account')}
          hint={
            team && status?.space ? (
              <span data-selectable>
                {status.space.spaceName} · {status.space.serverUrl}
              </span>
            ) : status?.available === false ? (
              t('team.signIn.unavailable.title')
            ) : (
              t('team.account.signedOutHint')
            )
          }
        >
          {!team ? (
            <Button icon={<LogIn size={16} />} onClick={openTeamSignIn}>
              {t('team.signIn.action')}
            </Button>
          ) : (
            <StatusIndicator
              status={HEALTH_STATUS[teamHealth(status!)]}
              label={t(`team.health.${teamHealth(status!)}` as MessageKey)}
            />
          )}
        </Row>
        {team && status!.state === 'needsSignIn' && (
          <GroupBlock className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 bg-warning/10">
            <div role="alert" className="min-w-0 flex-1 basis-60">
              <p className="text-label text-foreground">{t('team.account.needsSignIn.title')}</p>
              <p className="mt-0.5 text-caption text-muted-foreground">
                {/* Bound to another key of this device (TD-025): said as it is; any other
                    401 — including a device disabled meanwhile — stays neutral, as the
                    Team Server does not say why before the next sign-in. */}
                {status!.lastError?.code === 'team.device_mismatch'
                  ? t('team.account.mismatch.hint')
                  : t('team.account.needsSignIn.hint')}
              </p>
            </div>
            <Button variant="primary" icon={<LogIn size={16} />} onClick={openTeamSignIn}>
              {t('team.signIn.again')}
            </Button>
          </GroupBlock>
        )}
        {team && status!.state === 'signedIn' && status!.device?.status === 'disabled' && (
          <GroupBlock className="bg-destructive/10">
            <div role="alert" data-testid="team-device-disabled">
              <p className="text-label text-foreground">{t('team.account.disabled.title')}</p>
              <p className="mt-0.5 text-caption text-muted-foreground">
                {t('team.account.disabled.hint')}
              </p>
            </div>
          </GroupBlock>
        )}
      </Section>
      {team && <SpaceSection status={status!} />}
      {team && status!.state === 'signedIn' && <AccessSection status={status!} />}
      {team && <SignOutSection status={status!} />}
      <TeamSignInDialog />
    </>
  );
}

function Value({ children }: { children: React.ReactNode }) {
  return (
    <span className="max-w-full min-w-0 truncate text-body text-foreground" data-selectable>
      {children}
    </span>
  );
}

function SpaceSection({ status }: { status: TeamStatus }) {
  const { space, member, device } = status;
  return (
    <Section title={t('team.account.sectionSpace')} subtitle={t('team.account.sectionSpaceHint')}>
      {space && (
        <Row label={t('team.account.space')} hint={<span data-selectable>{space.serverUrl}</span>}>
          <Value>{space.spaceName}</Value>
        </Row>
      )}
      {member && (
        <Row
          label={t('team.account.member')}
          hint={<span data-selectable>{member.email || member.login}</span>}
        >
          <Value>{member.displayName || member.login}</Value>
        </Row>
      )}
      {member && (
        <Row label={t('team.account.role')}>
          <Value>{t(`team.role.${member.role}` as MessageKey)}</Value>
        </Row>
      )}
      {status.capabilities?.openAdmin && (
        <Row label={t('team.account.admin')} hint={t('team.account.adminHint')}>
          <TeamAdminButton />
        </Row>
      )}
      {device && (
        <Row
          label={t('team.account.device')}
          hint={
            <span className="font-mono" data-selectable>
              {device.fingerprint}
            </span>
          }
        >
          <Value>{device.name}</Value>
          <StatusIndicator
            status={
              device.status === 'active' ? 'ok' : device.status === 'pending' ? 'warning' : 'error'
            }
            label={t(`team.device.${device.status}` as MessageKey)}
          />
        </Row>
      )}
    </Section>
  );
}

function AccessSection({ status }: { status: TeamStatus }) {
  const syncing = useTeam((s) => s.syncing);
  const [renewing, setRenewing] = useState(false);
  const cert = status.certificate;
  // A disabled device: no certificate is offered, not even a saved one (CLIENT_IPC.md).
  const disabled = status.device?.status === 'disabled';
  const certText = disabled
    ? t('team.account.certificate.disabled')
    : !cert
      ? t('team.account.certificate.none')
      : cert.state === 'expired'
        ? t('team.account.certificate.expired', { time: formatTeamTime(cert.validBefore) })
        : t('team.account.certificate.valid', { time: formatTeamTime(cert.validBefore) });
  // Said once, in the pane's own words, above (the disabled device block).
  const lastError =
    status.lastError && !(disabled && status.lastError.code === 'team.device_disabled')
      ? status.lastError
      : null;
  const syncText = [
    status.lastSyncAt
      ? t('team.account.sync.at', { time: formatTeamTime(status.lastSyncAt) })
      : t('team.account.sync.never'),
    status.online === false ? t('team.account.sync.offline') : '',
    status.pendingEvents > 0
      ? t('team.account.sync.pendingEvents', { count: status.pendingEvents })
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Section title={t('team.account.sectionAccess')} subtitle={t('team.account.sectionAccessHint')}>
      <Row label={t('team.account.certificate')} hint={certText}>
        {!disabled && (
          <Button
            icon={<RotateCw size={16} />}
            busy={renewing}
            onClick={async () => {
              setRenewing(true);
              try {
                await useTeam.getState().renewCertificate();
                toast.success(t('team.account.renewed'));
              } catch (e) {
                fail(e);
              } finally {
                setRenewing(false);
              }
            }}
          >
            {t('team.account.renew')}
          </Button>
        )}
      </Row>
      <Row label={t('team.account.sync')} hint={syncText}>
        <Button
          icon={<RefreshCw size={16} />}
          busy={syncing}
          onClick={() =>
            useTeam
              .getState()
              .sync()
              .then(() => toast.success(t('team.account.synced')), fail)
          }
        >
          {t('team.account.syncNow')}
        </Button>
      </Row>
      {lastError && (
        <GroupBlock>
          <div role="alert">
            <p className="text-label text-foreground">{t('team.account.lastError')}</p>
            <p className="mt-0.5 text-caption text-destructive" data-selectable>
              {describeError(lastError)}
            </p>
          </div>
        </GroupBlock>
      )}
    </Section>
  );
}

function SignOutSection({ status }: { status: TeamStatus }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const space = status.space?.spaceName ?? '';
  return (
    <Section title={t('team.account.sectionSignOut')}>
      <Row label={t('team.account.signOut')} hint={t('team.account.signOutHint')}>
        <Button variant="danger" icon={<LogOut size={16} />} onClick={() => setAsking(true)}>
          {t('team.account.signOut')}
        </Button>
      </Row>
      <Dialog
        open={asking}
        title={t('team.account.signOut.title', { space })}
        onClose={() => setAsking(false)}
        width={480}
      >
        <div className="flex flex-col gap-3 text-body">
          <div>
            <p className="text-label text-foreground">{t('team.account.signOut.erased')}</p>
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              <li>{t('team.account.signOut.erased.access')}</li>
              <li>{t('team.account.signOut.erased.key')}</li>
              <li>{t('team.account.signOut.erased.cache')}</li>
            </ul>
          </div>
          {status.openSessions > 0 && (
            <p className="text-warning-foreground dark:text-warning">
              {t('team.account.signOut.sessions', { count: status.openSessions })}
            </p>
          )}
          <div>
            <p className="text-label text-foreground">{t('team.account.signOut.kept')}</p>
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              <li>{t('team.account.signOut.kept.personal')}</li>
              <li>{t('team.account.signOut.kept.settings')}</li>
            </ul>
          </div>
        </div>
        <DialogActions
          primary={{
            label: t('team.account.signOut'),
            destructive: true,
            busy,
            onClick: async () => {
              setBusy(true);
              try {
                await useTeam.getState().logout();
                forgetOsUsers();
                setAsking(false);
                toast.success(t('team.account.signedOut'));
              } catch (e) {
                fail(e);
              } finally {
                setBusy(false);
              }
            },
          }}
          cancel={() => setAsking(false)}
        />
      </Dialog>
    </Section>
  );
}
