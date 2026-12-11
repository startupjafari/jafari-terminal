import { useEffect, useMemo } from 'react';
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
  notificationTitle,
  notificationType,
  severityOf,
  unreadCount,
  type Severity,
} from '../lib/notifications';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Badge } from '../ui/badge';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { ListSkeleton } from '../ui/skeletons';

const POLL_MS = 30_000;

const SEVERITY_ICON: Record<Severity, LucideIcon> = {
  critical: ShieldAlert,
  warning: AlertTriangle,
  info: Info,
};

const SEVERITY_BADGE: Record<Severity, 'destructive' | 'warning' | 'info'> = {
  critical: 'destructive',
  warning: 'warning',
  info: 'info',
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
  const action = useAction();
  const now = nowUnix();

  const query = useQuery(() => api.listNotifications({}), 'notifications', POLL_MS);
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

      {!manages && (
        <p className="shrink-0 border-b border-sidebar-border px-4 pb-3 text-xs leading-4 text-muted-foreground">
          {t('notifications.readOnly')}
        </p>
      )}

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
          <EmptyState className="m-3" icon={<Bell />} title={t('notifications.empty')} />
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
                        {/* The type and how serious it is, in words (the chip says it in colour). */}
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">
                            {t(`notifications.type.${notificationType(n.kind)}`)}
                          </Badge>
                          <Badge variant={SEVERITY_BADGE[severity]}>
                            {severityLabel(severity)}
                          </Badge>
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
