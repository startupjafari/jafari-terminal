import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Activity,
  Ban,
  Bell,
  ChevronDown,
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
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  TerminalSquare,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { RoleBadge } from '../components/badges';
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
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../ui/breadcrumb';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Flag, type FlagCode } from '../ui/flag';
import { IconButton } from '../ui/icon-button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { NAV, NAV_SECTIONS, navFor, type NavItem, type ScreenId } from './nav';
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

const SIDEBAR_STORAGE_KEY = 'jafari-team-admin.sidebar';
/** Below this width the expanded sidebar leaves the content too narrow: start as a rail. */
const RAIL_BY_DEFAULT = '(max-width: 1279px)';

function loadCollapsed(): boolean {
  try {
    const saved = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (saved === 'rail') return true;
    if (saved === 'full') return false;
  } catch {
    // Storage unavailable: decide by the window width.
  }
  return window.matchMedia?.(RAIL_BY_DEFAULT).matches ?? false;
}

function CountBadge({
  n,
  label,
  tone = 'info',
  rail,
}: {
  n: number;
  label: string;
  tone?: 'info' | 'danger';
  /** In the icon rail: a small pill on the icon's corner instead of the row's end. */
  rail?: boolean;
}) {
  if (n <= 0) return null;
  return (
    <span
      data-count
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full font-semibold tabular-nums',
        rail
          ? 'absolute top-1 right-1.5 h-4 min-w-4 px-1 text-[0.625rem] leading-none ring-2 ring-sidebar'
          : 'ml-auto h-5 min-w-5 px-1.5 text-[0.6875rem]',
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

/** Theme (light / dark) and language (a select of three); also shown on the sign-in page. */
export function AppearanceControls() {
  const [theme, setTheme] = useState<ThemeChoice>(loadThemeChoice);
  const locale = useLocale();
  useEffect(() => applyTheme(theme), [theme]);
  const next: ThemeChoice = theme === 'light' ? 'dark' : 'light';
  const ThemeIcon = THEME_ICON[theme];
  return (
    <div className="flex items-center gap-2">
      <IconButton
        label={t(next === 'dark' ? 'shell.theme.toDark' : 'shell.theme.toLight')}
        icon={<ThemeIcon className="size-5" />}
        onClick={() => {
          applyTheme(next, true);
          setTheme(next);
        }}
      />
      <Select value={locale} onValueChange={(value) => setLocale(value as Locale, true)}>
        <SelectTrigger
          aria-label={t('shell.language', { value: LANGUAGE_NAME[locale] })}
          className="w-36 gap-2"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent align="end">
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
    </div>
  );
}

/** «AB» for the avatar circle: the first letters of the first two words. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : [name.trim()[0]];
  return letters.join('').toUpperCase() || '?';
}

/** The signed-in frame: sidebar with role-aware navigation, top bar, the screen. */
export function Shell({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  return (
    <CountsProvider me={me.member}>
      <ShellFrame active={active}>{children}</ShellFrame>
    </CountsProvider>
  );
}

/** The product mark and the space name: the first row of the sidebar. */
function Brand({ rail }: { rail?: boolean }) {
  const meta = useMeta();
  return (
    <div
      className={cn(
        'flex h-(--h-topbar) shrink-0 items-center gap-3 border-b border-sidebar-border',
        rail ? 'justify-center px-0' : 'px-5',
      )}
    >
      <BrandMark />
      <div className={cn('min-w-0 flex-1', rail && 'sr-only')}>
        <p className="truncate text-sm leading-5 font-semibold">{meta.spaceName}</p>
        {/* A product name: never machine-translated by the browser. */}
        <p translate="no" className="truncate text-xs leading-4 text-muted-foreground">
          {t('shell.product')}
        </p>
      </div>
    </div>
  );
}

/** The sectioned navigation. `rail` — icons only, labels in tooltips. */
function Navigation({
  items,
  active,
  rail,
  onNavigate,
}: {
  items: readonly NavItem[];
  active: ScreenId | undefined;
  rail?: boolean;
  onNavigate?: () => void;
}) {
  const { counts } = useCounts();
  return (
    <nav aria-label={t('shell.nav')} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
      {NAV_SECTIONS.map((section, index) => {
        const inSection = items.filter((item) => item.section === section);
        if (inSection.length === 0) return null;
        const heading = t(`nav.section.${section}` as MessageKey);
        return (
          <div key={section} className={cn(index > 0 && 'mt-4')}>
            {rail ? (
              // The rail has no room for a caption: a hairline separates the sections.
              <>
                {index > 0 && <div className="mx-2 mb-4 h-px bg-sidebar-border" aria-hidden />}
                <p className="sr-only">{heading}</p>
              </>
            ) : (
              <p className="px-3 pb-1.5 text-xs leading-4 font-semibold tracking-wide text-subtle-foreground uppercase">
                {heading}
              </p>
            )}
            <ul className="flex flex-col gap-1">
              {inSection.map((item) => {
                const Icon = ICONS[item.id];
                const current = item.id === active;
                const counter = COUNTED[item.id];
                const n = counter && counts ? counts[counter] : 0;
                const link = (
                  <Link
                    to={item.path}
                    onClick={onNavigate}
                    aria-current={current ? 'page' : undefined}
                    className={cn(
                      'relative flex h-10 items-center gap-3 rounded-xl text-sm font-medium outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
                      rail ? 'justify-center px-0' : 'px-3',
                      current
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    <Icon className="size-5 shrink-0" aria-hidden />
                    <span data-nav-label className={cn('min-w-0 truncate', rail && 'sr-only')}>
                      {t(item.label)}
                    </span>
                    <CountBadge
                      n={n}
                      rail={rail}
                      label={t('shell.count', { n })}
                      tone={
                        item.id === 'notifications' && (counts?.criticalNotifications ?? 0) > 0
                          ? 'danger'
                          : 'info'
                      }
                    />
                  </Link>
                );
                return (
                  <li key={item.id}>
                    {rail ? (
                      <Tooltip>
                        <TooltipTrigger asChild>{link}</TooltipTrigger>
                        <TooltipContent side="right">{t(item.label)}</TooltipContent>
                      </Tooltip>
                    ) : (
                      link
                    )}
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

/** Avatar, name and role; opens the account menu. */
function UserMenu() {
  const me = useMe();
  const { signOut } = useSession();
  const items = navFor(me.member.role).filter((item) => item.section === 'account');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('shell.userMenu', { name: me.member.displayName })}
          className="flex h-10 max-w-64 min-w-0 shrink-0 items-center gap-2.5 rounded-xl pr-2 pl-1 text-left outline-none hover:bg-muted focus-visible:ring-4 focus-visible:ring-ring/20 aria-expanded:bg-muted"
        >
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
          >
            {initials(me.member.displayName)}
          </span>
          <span className="hidden min-w-0 flex-col md:flex">
            <span className="truncate text-sm leading-5 font-medium">{me.member.displayName}</span>
            <span className="truncate text-xs leading-4 text-muted-foreground">
              {t(`role.${me.member.role}` as MessageKey)}
            </span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <div className="flex items-start justify-between gap-3 px-2.5 py-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{me.member.displayName}</p>
            <p className="truncate text-xs text-muted-foreground">{me.member.email}</p>
          </div>
          <RoleBadge role={me.member.role} />
        </div>
        {items.length > 0 && <DropdownMenuSeparator />}
        {items.map((item) => {
          const Icon = ICONS[item.id];
          return (
            <DropdownMenuItem key={item.id} asChild>
              <Link to={item.path}>
                <Icon aria-hidden />
                {t(item.label)}
              </Link>
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => void signOut()}>
          <LogOut aria-hidden />
          {t('shell.signOut')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShellFrame({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  const items = navFor(me.member.role);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [drawer, setDrawer] = useState(false);
  const current = NAV.find((item) => item.id === active);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? 'rail' : 'full');
    } catch {
      // Not persisted.
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full bg-canvas">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-xl focus:bg-card focus:px-4 focus:py-2.5 focus:ring-4 focus:ring-ring/20"
      >
        {t('shell.skip')}
      </a>

      {/* From 1024 px: the sidebar, full or as an icon rail. */}
      <aside
        data-collapsed={collapsed || undefined}
        className={cn(
          'hidden shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-(--motion-panel) motion-reduce:transition-none lg:flex',
          collapsed ? 'w-(--sidebar-rail-w)' : 'w-(--sidebar-w)',
        )}
      >
        <Brand rail={collapsed} />
        <Navigation items={items} active={active} rail={collapsed} />
      </aside>

      {/* Below 1024 px: the same navigation in a sheet. */}
      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent
          side="left"
          hideClose
          className="w-(--sidebar-w) max-w-[85vw] gap-0 bg-sidebar p-0 text-sidebar-foreground"
        >
          <SheetTitle className="sr-only">{t('shell.nav')}</SheetTitle>
          <SheetDescription className="sr-only">{t('shell.product')}</SheetDescription>
          <Brand />
          <Navigation items={items} active={active} onNavigate={() => setDrawer(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-(--h-topbar) shrink-0 items-center gap-3 border-b border-border bg-sidebar px-(--page-gutter)">
          <IconButton
            className="-ml-2 lg:hidden"
            label={t('shell.menu.open')}
            icon={<Menu className="size-5" />}
            onClick={() => setDrawer(true)}
          />
          <IconButton
            className="-ml-2 hidden lg:inline-flex"
            label={collapsed ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')}
            icon={
              collapsed ? (
                <PanelLeftOpen className="size-5" />
              ) : (
                <PanelLeftClose className="size-5" />
              )
            }
            onClick={toggleCollapsed}
          />
          {current && (
            <Breadcrumb className="flex-1">
              <BreadcrumbList>
                <BreadcrumbItem className="hidden shrink-0 sm:inline-flex">
                  {t(`nav.section.${current.section}` as MessageKey)}
                </BreadcrumbItem>
                <BreadcrumbSeparator className="hidden sm:block" />
                <BreadcrumbItem>
                  <BreadcrumbPage>{t(current.label)}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {items.some((item) => item.id === 'notifications') && <NotificationBell />}
            <AppearanceControls />
            <span className="mx-2 h-6 w-px bg-border" aria-hidden />
            <UserMenu />
          </div>
        </header>
        <div id="main" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}
