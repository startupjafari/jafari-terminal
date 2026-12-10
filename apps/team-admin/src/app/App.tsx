import { lazy, Suspense, useEffect } from 'react';
import { ShieldOff } from 'lucide-react';

import { errorDetails, errorMessage } from '../api/errors';
import { SIGNIN_PATH } from '../api/routes';
import { t } from '../i18n';
import { LoginScreen } from '../screens/login';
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

/**
 * Every screen behind the sign-in is its own chunk, loaded when first opened:
 * the entry chunk carries the shell, the kit and the sign-in page only.
 */
function lazyScreen<M>(load: () => Promise<M>, pick: (m: M) => React.ComponentType) {
  return lazy(() => load().then((m) => ({ default: pick(m) })));
}

const OverviewScreen = lazyScreen(
  () => import('../screens/overview'),
  (m) => m.OverviewScreen,
);
const PresenceScreen = lazyScreen(
  () => import('../screens/overview'),
  (m) => m.PresenceScreen,
);
const AuditScreen = lazyScreen(
  () => import('../screens/audit'),
  (m) => m.AuditScreen,
);
const MembersScreen = lazyScreen(
  () => import('../screens/members'),
  (m) => m.MembersScreen,
);
const DevicesScreen = lazyScreen(
  () => import('../screens/devices'),
  (m) => m.DevicesScreen,
);
const MyDevicesScreen = lazyScreen(
  () => import('../screens/devices'),
  (m) => m.MyDevicesScreen,
);
const ServersScreen = lazyScreen(
  () => import('../screens/servers'),
  (m) => m.ServersScreen,
);
const GroupsScreen = lazyScreen(
  () => import('../screens/groups'),
  (m) => m.GroupsScreen,
);
const PoliciesScreen = lazyScreen(
  () => import('../screens/policies'),
  (m) => m.PoliciesScreen,
);
const RevocationsScreen = lazyScreen(
  () => import('../screens/revocations'),
  (m) => m.RevocationsScreen,
);
const AuthoritiesScreen = lazyScreen(
  () => import('../screens/authorities'),
  (m) => m.AuthoritiesScreen,
);
const SettingsScreen = lazyScreen(
  () => import('../screens/settings'),
  (m) => m.SettingsScreen,
);
const AccessScreen = lazyScreen(
  () => import('../screens/access'),
  (m) => m.AccessScreen,
);
const ChangesScreen = lazyScreen(
  () => import('../screens/changes'),
  (m) => m.ChangesScreen,
);
const NotificationsScreen = lazyScreen(
  () => import('../screens/notifications'),
  (m) => m.NotificationsScreen,
);
const SecurityScreen = lazyScreen(
  () => import('../screens/security'),
  (m) => m.SecurityScreen,
);
const BreakGlassScreen = lazyScreen(
  () => import('../screens/break-glass'),
  (m) => m.BreakGlassScreen,
);
const SecurityKeysScreen = lazyScreen(
  () => import('../screens/security-keys'),
  (m) => m.SecurityKeysScreen,
);
const ScimScreen = lazyScreen(
  () => import('../screens/scim'),
  (m) => m.ScimScreen,
);

const GatewaysScreen = lazyScreen(
  () => import('../screens/gateways'),
  (m) => m.GatewaysScreen,
);
const SessionsScreen = lazyScreen(
  () => import('../screens/sessions'),
  (m) => m.SessionsScreen,
);
const RecordingsScreen = lazyScreen(
  () => import('../screens/recordings'),
  (m) => m.RecordingsScreen,
);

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
  myKeys: () => <SecurityKeysScreen />,
  notifications: () => <NotificationsScreen />,
  access: () => <AccessScreen />,
  changes: () => <ChangesScreen />,
  security: () => <SecurityScreen />,
  breakGlass: () => <BreakGlassScreen />,
  scim: () => <ScimScreen />,
  gateways: () => <GatewaysScreen />,
  sessions: () => <SessionsScreen />,
  recordings: () => <RecordingsScreen />,
};

/**
 * The console has no `/login` route: that path belongs to the Team Server's
 * own page, the only place where a Terminal/CLI login is approved or denied.
 */
function Routes() {
  const { state, refresh } = useSession();
  const location = useLocation();
  const onSignIn = location.pathname.replace(/\/+$/, '') === SIGNIN_PATH;
  const role = state.status === 'signedIn' ? state.me.member.role : undefined;

  // - anonymous anywhere: the sign-in screen, under its own address;
  // - signed in on `/signin` (just signed in, or a stale bookmark): go home;
  // - `/` is only the admins' Overview: other roles land on their first screen.
  const redirectTo =
    state.status === 'anonymous'
      ? onSignIn
        ? undefined
        : SIGNIN_PATH
      : role && (onSignIn || (location.pathname === '/' && !canOpen(role, 'overview')))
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
  if (state.status === 'anonymous') return <LoginScreen />;
  if (redirectTo) return null;

  const screen = screenForPath(location.pathname);
  const allowed = screen && canOpen(state.me.member.role, screen.id);
  return (
    <Shell active={allowed ? screen.id : undefined}>
      {allowed ? (
        // Remount per screen: no state leaks from one section into another.
        <div key={screen.id} className="flex min-h-0 flex-1 flex-col">
          <Suspense fallback={<LoadingState variant="block" />}>{SCREENS[screen.id]()}</Suspense>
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
