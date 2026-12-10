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
  Laptop,
  LayoutDashboard,
  LogOut,
  Fingerprint,
  Menu,
  MonitorSmartphone,
  Network,
  Moon,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  TerminalSquare,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { BrandMark } from '../components/brand-mark';
import {
  getLocale,
  LOCALES,
  setLocale,
  subscribeLocale,
  t,
  type Locale,
  type MessageKey,
} from '../i18n';
import { cn } from '../lib/utils';
import { Flag, type FlagCode } from '../ui/flag';
import { IconButton } from '../ui/icon-button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../ui/sheet';
import { NAV_SECTIONS, navFor, type NavItem, type ScreenId } from './nav';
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
        'ml-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[0.6875rem] font-semibold tabular-nums',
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
      className="relative inline-flex size-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-4 focus-visible:ring-ring/20"
    >
      <Bell className={cn('size-5', critical > 0 && 'text-destructive')} aria-hidden />
      {n > 0 && (
        <span
          aria-hidden
          className={cn(
            'absolute top-1 right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] leading-none font-semibold tabular-nums ring-2 ring-sidebar',
            critical > 0 ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground',
          )}
        >
          {n > 99 ? '99+' : n}
        </span>
      )}
    </Link>
  );
}

const THEME_ICON: Record<ThemeChoice, LucideIcon> = { light: Sun, dark: Moon };

/** Each language is named in itself, so a reader finds theirs whatever is on screen. */
const LANGUAGE_NAME: Record<Locale, string> = {
  ru: 'Русский',
  kk: 'Қазақша',
  en: 'English',
};

/** The flag of each language, drawn as in StudentHub (Kazakhstan is `kz` there). */
const FLAG: Record<Locale, FlagCode> = { ru: 'ru', kk: 'kz', en: 'en' };

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale);
}

/**
 * Theme (light / dark) and language (a select of three). On the sign-in page they sit
 * in its top right corner; in the sidebar (`stretch`) the language select takes the
 * row and the theme button closes it.
 */
export function AppearanceControls({ stretch }: { stretch?: boolean }) {
  const [theme, setTheme] = useState<ThemeChoice>(loadThemeChoice);
  const locale = useLocale();
  useEffect(() => applyTheme(theme), [theme]);
  const next: ThemeChoice = theme === 'light' ? 'dark' : 'light';
  const ThemeIcon = THEME_ICON[theme];
  const themeButton = (
    <IconButton
      label={t(next === 'dark' ? 'shell.theme.toDark' : 'shell.theme.toLight')}
      icon={<ThemeIcon className="size-5" />}
      onClick={() => {
        applyTheme(next, true);
        setTheme(next);
      }}
    />
  );
  return (
    <div className="flex items-center gap-2">
      {!stretch && themeButton}
      <Select value={locale} onValueChange={(value) => setLocale(value as Locale, true)}>
        <SelectTrigger
          aria-label={t('shell.language', { value: LANGUAGE_NAME[locale] })}
          className={cn('gap-2', stretch ? 'min-w-0 flex-1' : 'w-36')}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent align={stretch ? 'start' : 'end'} side={stretch ? 'top' : undefined}>
          {LOCALES.map((code) => (
            <SelectItem key={code} value={code} lang={code}>
              <span className="flex items-center gap-2">
                <Flag code={FLAG[code]} />
                {LANGUAGE_NAME[code]}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {stretch && themeButton}
    </div>
  );
}

/** «AB» for the avatar circle: the first letters of the first two words. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : [name.trim()[0]];
  return letters.join('').toUpperCase() || '?';
}

/** The signed-in frame: the sidebar (brand, navigation, account) and the screen. */
export function Shell({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  return (
    <CountsProvider me={me.member}>
      <ShellFrame active={active}>{children}</ShellFrame>
    </CountsProvider>
  );
}

/**
 * The first row of the sidebar, as in StudentHub: the product mark and the space name,
 * the bell on the right. There is no top bar: every screen has its own title.
 */
function SidebarHeader({ bell }: { bell: boolean }) {
  const meta = useMeta();
  return (
    <div className="flex h-(--h-topbar) shrink-0 items-center gap-3 pr-3 pl-5">
      <BrandMark />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm leading-5 font-semibold">{meta.spaceName}</p>
        {/* A product name: never machine-translated by the browser. */}
        <p translate="no" className="truncate text-xs leading-4 text-muted-foreground">
          {t('shell.product')}
        </p>
      </div>
      {bell && <NotificationBell />}
    </div>
  );
}

/** The sectioned navigation. */
function Navigation({
  items,
  active,
  onNavigate,
}: {
  items: readonly NavItem[];
  active: ScreenId | undefined;
  onNavigate?: () => void;
}) {
  const { counts } = useCounts();
  return (
    // `relative`: the visually hidden counters stay inside this scrolling list.
    <nav
      aria-label={t('shell.nav')}
      className="relative min-h-0 flex-1 overflow-y-auto px-3 pt-2 pb-3"
    >
      {NAV_SECTIONS.map((section, index) => {
        const inSection = items.filter((item) => item.section === section);
        if (inSection.length === 0) return null;
        return (
          <div key={section} className={cn(index > 0 && 'mt-4')}>
            <p className="px-3 pb-1.5 text-xs leading-4 font-semibold tracking-wide text-subtle-foreground uppercase">
              {t(`nav.section.${section}` as MessageKey)}
            </p>
            <ul className="flex flex-col gap-1">
              {inSection.map((item) => {
                const Icon = ICONS[item.id];
                const current = item.id === active;
                const counter = COUNTED[item.id];
                const n = counter && counts ? counts[counter] : 0;
                return (
                  <li key={item.id}>
                    <Link
                      to={item.path}
                      onClick={onNavigate}
                      aria-current={current ? 'page' : undefined}
                      className={cn(
                        'relative flex h-10 items-center gap-3 rounded-xl px-3 text-sm font-medium outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
                        current
                          ? 'bg-primary/10 text-primary'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      <Icon className="size-5 shrink-0" aria-hidden />
                      <span data-nav-label className="min-w-0 truncate">
                        {t(item.label)}
                      </span>
                      <CountBadge
                        n={n}
                        label={t('shell.count', { n })}
                        tone={
                          item.id === 'notifications' && (counts?.criticalNotifications ?? 0) > 0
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
  );
}

/**
 * The bottom of the sidebar, as in StudentHub's profile strip: theme and language, then
 * the signed-in person (avatar, name, role; the email on hover) and «Sign out».
 */
function SidebarFooter() {
  const me = useMe();
  const { signOut } = useSession();
  const { displayName, email, role } = me.member;
  return (
    <div className="flex shrink-0 flex-col gap-3 border-t border-sidebar-border px-4 py-3">
      <AppearanceControls stretch />
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3" title={email}>
          <span
            aria-hidden
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
          >
            {initials(displayName)}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm leading-5 font-medium">{displayName}</p>
            <p className="truncate text-xs leading-4 text-muted-foreground">
              {t(`role.${role}` as MessageKey)}
            </p>
          </div>
        </div>
        <IconButton
          label={t('shell.signOut')}
          icon={<LogOut className="size-5" />}
          onClick={() => void signOut()}
        />
      </div>
    </div>
  );
}

/** Brand, navigation, account: the sidebar from 1024 px and the sheet below it. */
function SidebarContent({
  items,
  active,
  onNavigate,
}: {
  items: readonly NavItem[];
  active: ScreenId | undefined;
  onNavigate?: () => void;
}) {
  return (
    <>
      <SidebarHeader bell={items.some((item) => item.id === 'notifications')} />
      <Navigation items={items} active={active} onNavigate={onNavigate} />
      <SidebarFooter />
    </>
  );
}

function ShellFrame({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  const items = navFor(me.member.role);
  const [drawer, setDrawer] = useState(false);
  const bell = items.some((item) => item.id === 'notifications');

  return (
    <div className="flex h-full min-h-0 w-full bg-canvas">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-xl focus:bg-card focus:px-4 focus:py-2.5 focus:ring-4 focus:ring-ring/20"
      >
        {t('shell.skip')}
      </a>

      {/* From 1024 px: the sidebar, always open. */}
      <aside className="hidden w-(--sidebar-w) shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground lg:flex">
        <SidebarContent items={items} active={active} />
      </aside>

      {/* Below 1024 px: the same sidebar in a sheet. */}
      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent
          side="left"
          hideClose
          className="w-(--sidebar-w) max-w-[85vw] gap-0 bg-sidebar p-0 text-sidebar-foreground"
        >
          <SheetTitle className="sr-only">{t('shell.nav')}</SheetTitle>
          <SheetDescription className="sr-only">{t('shell.product')}</SheetDescription>
          <SidebarContent items={items} active={active} onNavigate={() => setDrawer(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Below 1024 px only: the button that opens the sheet, the brand and the bell. */}
        <header className="flex h-(--h-topbar) shrink-0 items-center gap-3 border-b border-sidebar-border bg-sidebar px-(--page-gutter) lg:hidden">
          <IconButton
            className="-ml-2"
            label={t('shell.menu.open')}
            icon={<Menu className="size-5" />}
            onClick={() => setDrawer(true)}
          />
          <BrandMark />
          <p translate="no" className="min-w-0 flex-1 truncate text-sm font-semibold">
            {t('shell.product')}
          </p>
          {bell && <NotificationBell />}
        </header>
        <div id="main" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}
