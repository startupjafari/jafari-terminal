import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  CheckCheck,
  Info,
  MailCheck,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';
import type { Notification } from '@jafari-terminal/shared-types/team';

import { errorDetails, errorMessage } from '../api/errors';
import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useMe } from '../app/session';
import { NotificationLinks } from './notification-bits';
import { hasMessage, t, type MessageKey } from '../i18n';
import { formatAgo, formatDay, formatTime, nowUnix } from '../lib/format';
import {
  NOTIFICATION_KINDS,
  notificationTitle,
  severityOf,
  unreadCount,
  type Severity,
} from '../lib/notifications';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { SegmentedTabs } from '../ui/segmented-tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ListSkeleton } from '../ui/skeletons';

const ANY = '__any';
const POLL_MS = 30_000;

const SEVERITY_ICON: Record<Severity, LucideIcon> = {
  critical: ShieldAlert,
  warning: AlertTriangle,
  info: Info,
};

const SEVERITY_TEXT: Record<Severity, string> = {
  critical: 'text-destructive',
  warning: 'text-warning',
  info: 'text-info',
};

function severityLabel(severity: Severity): string {
  return t(`severity.${severity}` as MessageKey);
}

function deliveryText(delivery: string): string {
  const key = `notifications.delivery.${delivery}`;
  return hasMessage(key) ? t(key) : delivery;
}

function kindFilterLabel(kind: string): string {
  return kind.endsWith('*') ? `${kind.slice(0, -1)}…` : notificationTitle({ kind });
}

/** Local midnight of a unix time, in ms: the key of a day group. */
function dayStart(unix: number): number {
  const d = new Date(unix * 1000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Notifications by day, newest first: «Today», «Yesterday», then dates. */
function byDay(
  list: readonly Notification[],
): { key: number; label: string; items: Notification[] }[] {
  const today = dayStart(nowUnix());
  const groups: { key: number; label: string; items: Notification[] }[] = [];
  for (const n of list) {
    const key = dayStart(n.at);
    let group = groups.find((g) => g.key === key);
    if (!group) {
      const days = Math.round((today - key) / 86_400_000);
      const label =
        days === 0
          ? t('notifications.today')
          : days === 1
            ? t('notifications.yesterday')
            : formatDay(n.at);
      group = { key, label, items: [] };
      groups.push(group);
    }
    group.items.push(n);
  }
  return groups;
}

/**
 * What the server raised for administrators (ADMIN_GUIDE §22), as in StudentHub: the bell
 * opens this list in the sidebar in place of the sections, «Back» or Esc returns them.
 * The read state is shared by all administrators; the auditor reads the list only.
 */
export function NotificationsPanel({ onClose }: { onClose: () => void }) {
  const api = useApi();
  const me = useMe().member;
  const manages = canManage(me.role);
  const { refresh: refreshCounts } = useCounts();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [kind, setKind] = useState('');
  const action = useAction();
  const now = nowUnix();

  const query = useQuery(
    () => api.listNotifications({ unread: unreadOnly || undefined, kind: kind || undefined }),
    `notifications:${unreadOnly}:${kind}`,
    POLL_MS,
  );
  const unread = query.data ? unreadCount(query.data) : 0;
  const groups = useMemo(() => byDay(query.data ?? []), [query.data]);

  // Esc closes the panel. An open select or menu takes the key first (Radix stops it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const done = (ok: boolean) => {
    if (!ok) return;
    query.reload();
    refreshCounts();
  };
  const markRead = (n: Notification) =>
    void action.run(() => api.readNotification(n.id)).then(done);
  const markAll = () =>
    void action.run(() => api.readAllNotifications(), t('notifications.readAll.done')).then(done);

  const filtered = unreadOnly || kind !== '';

  return (
    <section aria-label={t('nav.notifications')} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-(--h-topbar) shrink-0 items-center gap-2 px-3">
        <IconButton
          label={t('notifications.back')}
          icon={<ArrowLeft className="size-5" />}
          onClick={onClose}
        />
        <h2 className="min-w-0 flex-1 truncate text-lg leading-7 font-semibold">
          {t('nav.notifications')}
        </h2>
        {manages && (
          <IconButton
            label={t('notifications.readAll')}
            icon={<CheckCheck className="size-5" />}
            disabled={unread === 0 || action.busy}
            onClick={markAll}
          />
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-b border-sidebar-border px-3 pb-3">
        <SegmentedTabs
          stretch
          aria-label={t('notifications.filter.read')}
          items={[
            { value: 'all', label: t('notifications.filter.all') },
            {
              value: 'unread',
              label: t('notifications.filter.unreadShort'),
              count: unreadOnly ? undefined : unread,
            },
          ]}
          value={unreadOnly ? 'unread' : 'all'}
          onChange={(v) => setUnreadOnly(v === 'unread')}
        />
        <Select value={kind || ANY} onValueChange={(v) => setKind(v === ANY ? '' : v)}>
          <SelectTrigger className="w-full" aria-label={t('notifications.filter.kind')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('notifications.filter.anyKind')}</SelectItem>
            {NOTIFICATION_KINDS.map((k) => (
              <SelectItem key={k} value={k}>
                {kindFilterLabel(k)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!manages && (
          <p className="px-1 text-xs leading-4 text-muted-foreground">
            {t('notifications.readOnly')}
          </p>
        )}
      </div>

      {/* `relative`: hidden texts stay inside this scrolling list. */}
      <div className="sh-scroll relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        {query.loading ? (
          <ListSkeleton rows={8} />
        ) : query.error !== undefined && query.error !== null && !query.data ? (
          <ErrorState
            className="m-3"
            message={errorMessage(query.error)}
            details={errorDetails(query.error)}
            onRetry={query.reload}
          />
        ) : groups.length === 0 ? (
          filtered ? (
            <EmptyState
              kind="filtered"
              className="m-3"
              onResetFilter={() => {
                setUnreadOnly(false);
                setKind('');
              }}
            />
          ) : (
            <EmptyState className="m-3" icon={<Bell />} title={t('notifications.empty')} />
          )
        ) : (
          groups.map((group) => (
            <div key={group.key} className="flex flex-col">
              <h3 className="px-4 pt-3 pb-1 text-xs leading-4 font-semibold tracking-wide text-subtle-foreground uppercase">
                {group.label}
              </h3>
              <ul aria-label={group.label} className="flex flex-col">
                {group.items.map((n) => {
                  const severity = severityOf(n);
                  const Icon = SEVERITY_ICON[severity];
                  return (
                    <li
                      key={n.id}
                      aria-label={`${notificationTitle(n)} · ${severityLabel(severity)}${n.read ? '' : ` · ${t('notifications.unread')}`}`}
                      className={cn(
                        'relative flex gap-3 px-4 py-3',
                        !n.read && 'bg-primary/[0.04]',
                      )}
                    >
                      {/* Unread: a dot on the left edge, as in StudentHub. */}
                      {!n.read && (
                        <span
                          aria-hidden
                          className="absolute top-[1.625rem] left-1.5 size-1.5 rounded-full bg-primary"
                        />
                      )}
                      {/* The severity is the colour of the chip (critical, warning, info). */}
                      <span
                        aria-hidden
                        title={severityLabel(severity)}
                        className={cn(
                          'flex size-9 shrink-0 items-center justify-center rounded-xl bg-current/10',
                          n.read ? 'text-muted-foreground' : SEVERITY_TEXT[severity],
                        )}
                      >
                        <Icon className="size-5" />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex items-baseline gap-2">
                          <p
                            className={cn(
                              'min-w-0 flex-1 text-sm leading-5',
                              n.read ? 'font-medium' : 'font-semibold',
                            )}
                          >
                            {notificationTitle(n)}
                          </p>
                          <time
                            className="shrink-0 text-xs leading-4 whitespace-nowrap text-muted-foreground tabular-nums"
                            dateTime={new Date(n.at * 1000).toISOString()}
                            title={formatTime(n.at)}
                          >
                            {formatAgo(n.at, now)}
                          </time>
                        </div>
                        <p
                          className="line-clamp-2 text-xs leading-4 break-words text-muted-foreground"
                          title={n.title}
                        >
                          {n.title}
                        </p>
                        <NotificationLinks notification={n} />
                        <div className="flex min-h-8 items-center gap-2">
                          <p className="min-w-0 flex-1 text-xs leading-4 text-subtle-foreground">
                            {deliveryText(n.delivery)}
                            {n.read && n.readByLogin
                              ? ` · ${t('notifications.readBy', { login: n.readByLogin, time: formatTime(n.readAt) })}`
                              : ''}
                          </p>
                          {manages && !n.read && (
                            <IconButton
                              size="sm"
                              className="-mr-1.5 shrink-0"
                              label={t('notifications.markRead')}
                              icon={<MailCheck />}
                              disabled={action.busy}
                              onClick={() => markRead(n)}
                            />
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
