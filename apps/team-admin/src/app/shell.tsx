import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Activity,
  Ban,
  Bell,
  ClipboardCheck,
  FolderTree,
  GitPullRequestArrow,
  Film,
  Hammer,
  IdCard,
  ShieldAlert,
  KeyRound,
  Languages,
  Laptop,
  LayoutDashboard,
  LogOut,
  Fingerprint,
  MonitorSmartphone,
  Network,
  Moon,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  SunMoon,
  TerminalSquare,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { RoleBadge } from '../components/badges';
import { getLocale, setLocale, subscribeLocale, t, type Locale, type MessageKey } from '../i18n';
import { cn } from '../lib/utils';
import { IconButton } from '../ui/icon-button';
import { NAV_SECTIONS, navFor, type ScreenId } from './nav';
import { Link } from './router';
import { CountsProvider, useCounts, type Counts } from './counts';
import { useMe, useMeta, useSession } from './session';
import { applyTheme, loadThemeChoice, type ThemeChoice } from './theme';

const ICONS: Record<ScreenId, LucideIcon> = {
  overview: LayoutDashboard,
  presence: Activity,
  audit: ScrollText,
  members: Users,
  devices: Laptop,
  servers: Server,
  groups: FolderTree,
  policies: ShieldCheck,
  revocations: Ban,
  authorities: KeyRound,
  settings: Settings,
  myDevices: MonitorSmartphone,
  myKeys: Fingerprint,
  notifications: Bell,
  access: ClipboardCheck,
  changes: GitPullRequestArrow,
  security: ShieldAlert,
  breakGlass: Hammer,
  scim: IdCard,
  gateways: Network,
  sessions: TerminalSquare,
  recordings: Film,
};

/** Which counter a navigation entry shows, if any. */
const COUNTED: Partial<Record<ScreenId, keyof Counts>> = {
  notifications: 'notifications',
  access: 'toDecide',
  changes: 'changes',
};

function CountBadge({
  n,
  label,
  tone = 'info',
}: {
  n: number;
  label: string;
  tone?: 'info' | 'danger';
}) {
  if (n <= 0) return null;
  return (
    <span
      data-count
      className={cn(
        'ml-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-caption font-semibold tabular-nums',
        tone === 'danger' ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground',
      )}
    >
      <span aria-hidden>{n > 99 ? '99+' : n}</span>
      {/* Spoken after the section name: «Notifications, need attention: 6». */}
      <span className="sr-only">, {label}</span>
    </span>
  );
}

/** The bell: unread notifications, red when one of them is critical. */
function NotificationBell() {
  const { counts } = useCounts();
  const n = counts?.notifications ?? 0;
  const critical = counts?.criticalNotifications ?? 0;
  return (
    <Link
      to="/notifications"
      aria-label={t('shell.bell', { n })}
      title={t('shell.bell', { n })}
      className="relative ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Bell className={cn('size-(--icon-lg)', critical > 0 && 'text-destructive')} aria-hidden />
      {n > 0 && (
        <span
          aria-hidden
          className={cn(
            'absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold tabular-nums',
            critical > 0 ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground',
          )}
        >
          {n > 99 ? '99+' : n}
        </span>
      )}
    </Link>
  );
}

const THEME_NEXT: Record<ThemeChoice, ThemeChoice> = {
  system: 'light',
  light: 'dark',
  dark: 'system',
};
const THEME_ICON: Record<ThemeChoice, LucideIcon> = { system: SunMoon, light: Sun, dark: Moon };

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale);
}

/** Theme and language switches; also shown on the sign-in page. */
export function AppearanceControls() {
  const [theme, setTheme] = useState<ThemeChoice>(loadThemeChoice);
  const locale = useLocale();
  useEffect(() => applyTheme(theme), [theme]);
  const ThemeIcon = THEME_ICON[theme];
  return (
    <div className="flex items-center gap-1">
      <IconButton
        label={t('shell.theme', { value: t(`shell.theme.${theme}` as MessageKey) })}
        icon={<ThemeIcon />}
        side="top"
        onClick={() => {
          const next = THEME_NEXT[theme];
          applyTheme(next, true);
          setTheme(next);
        }}
      />
      <IconButton
        label={t('shell.language', { value: locale === 'ru' ? 'Русский' : 'English' })}
        icon={<Languages />}
        side="top"
        onClick={() => setLocale(locale === 'ru' ? 'en' : 'ru', true)}
      />
    </div>
  );
}

/** The signed-in frame: sidebar with role-aware navigation, the screen on the right. */
export function Shell({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  return (
    <CountsProvider role={me.member.role}>
      <ShellFrame active={active}>{children}</ShellFrame>
    </CountsProvider>
  );
}

function ShellFrame({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  const { counts } = useCounts();
  const meta = useMeta();
  const { signOut } = useSession();
  const items = navFor(me.member.role);

  return (
    <div className="flex h-full min-h-0 w-full">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-card focus:px-3 focus:py-2"
      >
        {t('shell.skip')}
      </a>
      <aside className="flex w-(--sidebar-w) shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
        <div className="flex h-(--h-header) shrink-0 items-center gap-2 border-b border-sidebar-border px-3">
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-sm bg-primary font-mono text-caption font-semibold text-primary-foreground"
          >
            &gt;_
          </span>
          <div className="min-w-0">
            <p className="truncate text-heading">{meta.spaceName}</p>
          </div>
          {items.some((item) => item.id === 'notifications') && <NotificationBell />}
        </div>
        <nav aria-label={t('shell.nav')} className="min-h-0 flex-1 overflow-y-auto p-2">
          {NAV_SECTIONS.map((section) => {
            const inSection = items.filter((item) => item.section === section);
            if (inSection.length === 0) return null;
            return (
              <div key={section} className="mb-2">
                <p className="px-2 py-1 text-caption text-subtle-foreground">
                  {t(`nav.section.${section}` as MessageKey)}
                </p>
                <ul className="flex flex-col gap-0.5">
                  {inSection.map((item) => {
                    const Icon = ICONS[item.id];
                    const current = item.id === active;
                    const counter = COUNTED[item.id];
                    const n = counter && counts ? counts[counter] : 0;
                    return (
                      <li key={item.id}>
                        <Link
                          to={item.path}
                          aria-current={current ? 'page' : undefined}
                          className={cn(
                            'flex h-(--h-sidebar-row) items-center gap-2 rounded-lg px-2 text-label outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring',
                            current
                              ? 'bg-selection text-foreground'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          <Icon className="size-(--icon-lg) shrink-0" aria-hidden />
                          <span data-nav-label className="truncate">
                            {t(item.label)}
                          </span>
                          <CountBadge
                            n={n}
                            label={t('shell.count', { n })}
                            tone={
                              item.id === 'notifications' &&
                              (counts?.criticalNotifications ?? 0) > 0
                                ? 'danger'
                                : 'info'
                            }
                          />
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </nav>
        <div className="flex shrink-0 flex-col gap-2 border-t border-sidebar-border p-3">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-label">{me.member.displayName}</p>
              <p className="truncate text-caption text-muted-foreground">{me.member.email}</p>
            </div>
            <RoleBadge role={me.member.role} />
          </div>
          <div className="flex items-center justify-between">
            <AppearanceControls />
            <IconButton
              label={t('shell.signOut')}
              icon={<LogOut />}
              side="top"
              onClick={() => void signOut()}
            />
          </div>
        </div>
      </aside>
      <div id="main" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {children}
      </div>
    </div>
  );
}
