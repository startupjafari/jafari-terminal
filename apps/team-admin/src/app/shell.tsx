import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Activity,
  Ban,
  FolderTree,
  KeyRound,
  Languages,
  Laptop,
  LayoutDashboard,
  LogOut,
  MonitorSmartphone,
  Moon,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  SunMoon,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { RoleBadge } from '../components/badges';
import { getLocale, setLocale, subscribeLocale, t, type Locale, type MessageKey } from '../i18n';
import { cn } from '../lib/utils';
import { IconButton } from '../ui/icon-button';
import { NAV_SECTIONS, navFor, type ScreenId } from './nav';
import { Link } from './router';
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
};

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
                          <span className="truncate">{t(item.label)}</span>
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
