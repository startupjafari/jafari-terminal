import { useEffect } from 'react';
import { ShieldOff } from 'lucide-react';

import { errorDetails, errorMessage } from '../api/errors';
import { t } from '../i18n';
import { AuditScreen } from '../screens/audit';
import { AuthoritiesScreen } from '../screens/authorities';
import { DevicesScreen, MyDevicesScreen } from '../screens/devices';
import { GroupsScreen } from '../screens/groups';
import { LoginScreen, pendingLoginFromSearch } from '../screens/login';
import { MembersScreen } from '../screens/members';
import { OverviewScreen, PresenceScreen } from '../screens/overview';
import { PoliciesScreen } from '../screens/policies';
import { RevocationsScreen } from '../screens/revocations';
import { ServersScreen } from '../screens/servers';
import { SettingsScreen } from '../screens/settings';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { LoadingState } from '../ui/loading-state';
import { Toaster } from '../ui/sonner';
import { TooltipProvider } from '../ui/tooltip';
import { canOpen, homePath, screenForPath, type ScreenId } from './nav';
import { navigate, useLocation } from './router';
import { useSession } from './session';
import { Shell, useLocale } from './shell';

const SCREENS: Record<ScreenId, () => React.ReactNode> = {
  overview: () => <OverviewScreen />,
  presence: () => <PresenceScreen />,
  audit: () => <AuditScreen />,
  members: () => <MembersScreen />,
  devices: () => <DevicesScreen />,
  servers: () => <ServersScreen />,
  groups: () => <GroupsScreen />,
  policies: () => <PoliciesScreen />,
  revocations: () => <RevocationsScreen />,
  authorities: () => <AuthoritiesScreen />,
  settings: () => <SettingsScreen />,
  myDevices: () => <MyDevicesScreen />,
};

const LOGIN_PATH = '/login';

function Routes() {
  const { state, refresh } = useSession();
  const location = useLocation();
  const onLoginPath = location.pathname.replace(/\/+$/, '') === LOGIN_PATH;
  const pending = onLoginPath ? pendingLoginFromSearch(location.search) : null;
  const role = state.status === 'signedIn' ? state.me.member.role : undefined;

  // Signed in on `/login` (after a sign-in, or by a stale bookmark): go home.
  // `/` is only the admins' Overview; other roles land on their first screen.
  const redirectTo =
    role && !pending && (onLoginPath || (location.pathname === '/' && !canOpen(role, 'overview')))
      ? homePath(role)
      : undefined;
  useEffect(() => {
    if (redirectTo) navigate(redirectTo, { replace: true });
  }, [redirectTo]);

  if (state.status === 'loading') {
    return (
      <div className="flex h-full">
        <LoadingState variant="block" />
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="flex h-full">
        <ErrorState
          title={t('app.unreachable')}
          message={errorMessage(state.error)}
          details={errorDetails(state.error)}
          onRetry={() => void refresh()}
        />
      </div>
    );
  }
  // Approving a Terminal/CLI login is its own page even for a signed-in browser.
  if (pending || state.status === 'anonymous') {
    return <LoginScreen key={pending?.login ?? 'plain'} pending={pending} />;
  }
  if (redirectTo) return null;

  const screen = screenForPath(location.pathname);
  const allowed = screen && canOpen(state.me.member.role, screen.id);
  return (
    <Shell active={allowed ? screen.id : undefined}>
      {allowed ? (
        // Remount per screen: no state leaks from one section into another.
        <div key={screen.id} className="flex min-h-0 flex-1 flex-col">
          {SCREENS[screen.id]()}
        </div>
      ) : (
        <EmptyState
          icon={<ShieldOff />}
          title={screen ? t('app.forbidden.title') : t('app.notFound.title')}
          description={screen ? t('app.forbidden.description') : t('app.notFound.description')}
          action={
            <Button variant="outline" onClick={() => navigate(homePath(state.me.member.role))}>
              {t('app.goHome')}
            </Button>
          }
        />
      )}
    </Shell>
  );
}

export function App() {
  // Re-render the whole tree in the new language when the switch is used.
  const locale = useLocale();
  return (
    <TooltipProvider delayDuration={400}>
      <div key={locale} className="h-full">
        <Routes />
      </div>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}
