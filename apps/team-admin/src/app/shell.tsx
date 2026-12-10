import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  Activity,
  Ban,
  Check,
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
import { HoverCard } from 'radix-ui';

import { BrandMark } from '../components/brand-mark';
import { NotificationsPanel } from '../components/notifications-panel';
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
import {
  canReadNotifications,
  homePath,
  NAV_SECTIONS,
  navFor,
  NOTIFICATIONS_PATH,
  type NavItem,
  type ScreenId,
} from './nav';
import { Link, navigate, useLocation } from './router';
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

/** Opens the notifications panel of the sidebar (the «See all» links of the overview). */
const NotificationsPanelContext = createContext<() => void>(() => {});

export function useOpenNotifications(): () => void {
  return useContext(NotificationsPanelContext);
}

/**
 * The bell: unread notifications, red when one of them is critical. It opens the
 * notifications panel in the sidebar and closes it again, as in StudentHub.
 */
function NotificationBell({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { counts } = useCounts();
  const n = counts?.notifications ?? 0;
  const critical = counts?.criticalNotifications ?? 0;
  return (
    <button
      type="button"
      aria-label={t('shell.bell', { n })}
      title={t('shell.bell', { n })}
      aria-pressed={open}
      onClick={onToggle}
      className={cn(
        'relative inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
        open
          ? 'bg-primary/10 text-primary'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <Bell className={cn('size-5', critical > 0 && !open && 'text-destructive')} aria-hidden />
      {n > 0 && (
        <span
          data-count
          aria-hidden
          className={cn(
            'absolute top-1 right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] leading-none font-semibold tabular-nums ring-2 ring-sidebar',
            critical > 0 ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground',
          )}
        >
          {n > 99 ? '99+' : n}
        </span>
      )}
    </button>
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

/** Light ⇄ dark: one button, the icon shows the current theme, the name the next one. */
export function ThemeButton() {
  const [theme, setTheme] = useState<ThemeChoice>(loadThemeChoice);
  useEffect(() => applyTheme(theme), [theme]);
  const next: ThemeChoice = theme === 'light' ? 'dark' : 'light';
  const ThemeIcon = THEME_ICON[theme];
  return (
    <IconButton
      label={t(next === 'dark' ? 'shell.theme.toDark' : 'shell.theme.toLight')}
      icon={<ThemeIcon className="size-5" />}
      onClick={() => {
        applyTheme(next, true);
        setTheme(next);
      }}
    />
  );
}

/** Theme and language (a select of three) in the top right corner of the sign-in page. */
export function AppearanceControls() {
  const locale = useLocale();
  return (
    <div className="flex items-center gap-2">
      <ThemeButton />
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
function SidebarHeader({ bell }: { bell?: { open: boolean; onToggle: () => void } }) {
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
      {bell && <NotificationBell {...bell} />}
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
                      <CountBadge n={n} label={t('shell.count', { n })} />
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
 * The bottom of the sidebar, as in StudentHub's profile strip: the signed-in person
 * (avatar, name, role), the theme button and «Sign out». Hovering the person (or focusing
 * it, or a tap) opens a card with the email and the language of the interface — the way
 * StudentHub's logo opens its product switcher.
 */
function SidebarFooter() {
  const me = useMe();
  const { signOut } = useSession();
  const locale = useLocale();
  const [card, setCard] = useState(false);
  const { displayName, email, role } = me.member;
  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-sidebar-border px-3 py-3">
      <HoverCard.Root open={card} onOpenChange={setCard} openDelay={120} closeDelay={160}>
        <HoverCard.Trigger asChild>
          <button
            type="button"
            // A tap opens it on a touch screen; with a mouse it is already open by now,
            // and a toggle would close it under the pointer.
            onClick={() => setCard(true)}
            className="-ml-1 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-1 py-1 text-left outline-none hover:bg-muted focus-visible:ring-4 focus-visible:ring-ring/20 data-[state=open]:bg-muted"
          >
            <span
              aria-hidden
              className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
            >
              {initials(displayName)}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm leading-5 font-medium">{displayName}</span>
              <span className="truncate text-xs leading-4 text-muted-foreground">
                {t(`role.${role}` as MessageKey)}
              </span>
            </span>
            {/* The visible name stays the button's name; this says what it opens. */}
            <span className="sr-only">
              {', '}
              {t('shell.language', { value: LANGUAGE_NAME[locale] })}
            </span>
          </button>
        </HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            className="z-[200] w-(--sidebar-card-w) rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-float outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 motion-reduce:animate-none"
          >
            <div className="px-2.5 pt-1.5 pb-2">
              <p className="truncate text-sm leading-5 font-medium">{displayName}</p>
              <p className="truncate text-xs leading-4 text-muted-foreground">{email}</p>
            </div>
            <div className="mx-1 mb-1.5 h-px bg-border" aria-hidden />
            <p className="px-2.5 pb-1 text-xs leading-4 font-semibold tracking-wide text-subtle-foreground uppercase">
              {t('shell.languages')}
            </p>
            <div role="group" aria-label={t('shell.languages')} className="flex flex-col gap-0.5">
              {LOCALES.map((code) => {
                const current = code === locale;
                return (
                  <button
                    key={code}
                    type="button"
                    lang={code}
                    aria-pressed={current}
                    onClick={() => {
                      setCard(false);
                      if (!current) setLocale(code, true);
                    }}
                    className={cn(
                      'flex h-10 w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 text-left text-sm outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
                      current ? 'bg-primary/10 font-medium text-primary' : 'hover:bg-muted',
                    )}
                  >
                    <Flag code={FLAG[code]} />
                    <span className="min-w-0 flex-1 truncate">{LANGUAGE_NAME[code]}</span>
                    {current && <Check className="size-4 shrink-0" aria-hidden />}
                  </button>
                );
              })}
            </div>
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
      <ThemeButton />
      <IconButton
        label={t('shell.signOut')}
        icon={<LogOut className="size-5" />}
        onClick={() => void signOut()}
      />
    </div>
  );
}

/**
 * Brand, navigation, account: the sidebar from 1024 px and the sheet below it. With the
 * notifications panel open, the panel takes the place of the brand row and the sections.
 */
function SidebarContent({
  items,
  active,
  notifications,
  onToggleNotifications,
  onNavigate,
}: {
  items: readonly NavItem[];
  active: ScreenId | undefined;
  /** `undefined`: the role has no notifications (no bell). */
  notifications: boolean | undefined;
  onToggleNotifications: () => void;
  onNavigate?: () => void;
}) {
  return (
    <>
      {notifications ? (
        <NotificationsPanel onClose={onToggleNotifications} />
      ) : (
        <>
          <SidebarHeader
            bell={
              notifications === undefined
                ? undefined
                : { open: false, onToggle: onToggleNotifications }
            }
          />
          <Navigation items={items} active={active} onNavigate={onNavigate} />
        </>
      )}
      <SidebarFooter />
    </>
  );
}

function ShellFrame({ active, children }: { active: ScreenId | undefined; children: ReactNode }) {
  const me = useMe();
  const role = me.member.role;
  const items = navFor(role);
  const [drawer, setDrawer] = useState(false);
  const readsNotifications = canReadNotifications(role);
  const { pathname } = useLocation();
  // The panel is open on the screen it was opened on: going to another screen (a link
  // inside the panel, too) closes it. The address of the former notifications screen
  // lands on the home screen with the panel open.
  const [panelAt, setPanelAt] = useState<string | null>(() =>
    pathname === NOTIFICATIONS_PATH && readsNotifications ? homePath(role) : null,
  );
  const panel = panelAt === pathname;
  const setPanel = (open: boolean) => setPanelAt(open ? pathname : null);
  const notifications = readsNotifications ? panel : undefined;
  useEffect(() => {
    if (pathname === NOTIFICATIONS_PATH) navigate(homePath(role), { replace: true });
  }, [pathname, role]);

  const togglePanel = () => setPanel(!panel);
  const openPanel = () => {
    setPanel(true);
    // Below 1024 px the sidebar lives in the sheet.
    if (!window.matchMedia?.('(min-width: 1024px)').matches) setDrawer(true);
  };

  const content = (onNavigate?: () => void) => (
    <SidebarContent
      items={items}
      active={active}
      notifications={notifications}
      onToggleNotifications={togglePanel}
      onNavigate={onNavigate}
    />
  );

  return (
    <NotificationsPanelContext.Provider value={openPanel}>
      <div className="flex h-full min-h-0 w-full bg-canvas">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-xl focus:bg-card focus:px-4 focus:py-2.5 focus:ring-4 focus:ring-ring/20"
        >
          {t('shell.skip')}
        </a>

        {/* From 1024 px: the sidebar, always open. */}
        <aside className="hidden w-(--sidebar-w) shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground lg:flex">
          {content()}
        </aside>

        {/* Below 1024 px: the same sidebar in a sheet. */}
        <Sheet
          open={drawer}
          onOpenChange={(open) => {
            setDrawer(open);
            if (!open) setPanel(false);
          }}
        >
          <SheetContent
            side="left"
            hideClose
            className="w-(--sidebar-w) max-w-[85vw] gap-0 bg-sidebar p-0 text-sidebar-foreground"
          >
            <SheetTitle className="sr-only">{t('shell.nav')}</SheetTitle>
            <SheetDescription className="sr-only">{t('shell.product')}</SheetDescription>
            {content(() => setDrawer(false))}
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
            {readsNotifications && <NotificationBell open={false} onToggle={openPanel} />}
          </header>
          <div id="main" className="flex min-h-0 min-w-0 flex-1 flex-col">
            {children}
          </div>
        </div>
      </div>
    </NotificationsPanelContext.Provider>
  );
}
