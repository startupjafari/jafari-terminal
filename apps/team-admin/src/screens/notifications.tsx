import { useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCheck,
  Eye,
  Info,
  MailCheck,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';
import type { Notification } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useMe } from '../app/session';
import { SeverityBadge } from '../components/badges';
import { Toolbar, ToolbarCount } from '../components/layout';
import { NotificationLinks } from '../components/notification-bits';
import { CARD_SURFACE, Page, QueryView } from '../components/page';
import { hasMessage, t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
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
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { SegmentedTabs } from '../ui/segmented-tabs';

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

function deliveryText(delivery: string): string {
  const key = `notifications.delivery.${delivery}`;
  return hasMessage(key) ? t(key) : delivery;
}

function kindFilterLabel(kind: string): string {
  return kind.endsWith('*') ? `${kind.slice(0, -1)}…` : notificationTitle({ kind });
}

/**
 * What the server raised for administrators (ADMIN_GUIDE §22). The read state
 * is shared by all administrators; the auditor reads the list only.
 */
export function NotificationsScreen() {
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

  const markRead = (n: Notification) =>
    void action
      .run(() => api.readNotification(n.id))
      .then((ok) => {
        if (ok) {
          query.reload();
          refreshCounts();
        }
      });

  const filtered = unreadOnly || kind !== '';

  return (
    <Page
      title={t('nav.notifications')}
      subtitle={t('notifications.subtitle')}
      actions={
        manages && (
          <Button
            disabled={unread === 0 || action.busy}
            onClick={() =>
              void action
                .run(() => api.readAllNotifications(), t('notifications.readAll.done'))
                .then((ok) => {
                  if (ok) {
                    query.reload();
                    refreshCounts();
                  }
                })
            }
          >
            <CheckCheck aria-hidden />
            {t('notifications.readAll')}
          </Button>
        )
      }
    >
      {!manages && (
        <Alert variant="info" role="status">
          <Eye aria-hidden />
          <AlertDescription>{t('notifications.readOnly')}</AlertDescription>
        </Alert>
      )}
      <Toolbar
        actions={
          query.data && (
            <ToolbarCount>
              {t('notifications.count', { unread, total: query.data.length })}
            </ToolbarCount>
          )
        }
      >
        <SegmentedTabs
          aria-label={t('notifications.filter.read')}
          items={[
            { value: 'all', label: t('notifications.filter.all') },
            { value: 'unread', label: t('notifications.filter.unread') },
          ]}
          value={unreadOnly ? 'unread' : 'all'}
          onChange={(v) => setUnreadOnly(v === 'unread')}
        />
        <Select value={kind || ANY} onValueChange={(v) => setKind(v === ANY ? '' : v)}>
          <SelectTrigger className="w-64" aria-label={t('notifications.filter.kind')}>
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
      </Toolbar>
      <QueryView
        query={query}
        skeletonColumns={3}
        isEmpty={(list) => list.length === 0}
        empty={
          filtered ? (
            <EmptyState
              kind="filtered"
              bordered
              onResetFilter={() => {
                setUnreadOnly(false);
                setKind('');
              }}
            />
          ) : (
            <EmptyState bordered icon={<Bell />} title={t('notifications.empty')} />
          )
        }
      >
        {(list) => (
          // One card for the whole list, down to the bottom of the page; rows share
          // one grid, so chips, texts, times and buttons stand on common verticals.
          <div
            className={cn(CARD_SURFACE, 'flex min-w-0 flex-[1_0_auto] flex-col overflow-hidden')}
          >
            <ul
              aria-label={t('nav.notifications')}
              className="flex flex-col divide-y divide-border"
            >
              {list.map((n) => {
                const severity = severityOf(n);
                const Icon = SEVERITY_ICON[severity];
                return (
                  <li
                    key={n.id}
                    aria-label={`${notificationTitle(n)}${n.read ? '' : ` · ${t('notifications.unread')}`}`}
                    className={cn(
                      'grid min-w-0 items-center gap-x-4 px-4 py-3',
                      manages
                        ? 'grid-cols-[auto_minmax(0,1fr)_auto_2rem]'
                        : 'grid-cols-[auto_minmax(0,1fr)_auto]',
                      !n.read && 'bg-primary/[0.03]',
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        'flex size-10 shrink-0 items-center justify-center rounded-xl bg-current/10',
                        n.read ? 'text-muted-foreground' : SEVERITY_TEXT[severity],
                      )}
                    >
                      <Icon className="size-5" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'text-sm leading-5',
                            n.read ? 'font-medium' : 'font-semibold',
                          )}
                        >
                          {notificationTitle(n)}
                        </span>
                        <SeverityBadge severity={severity} />
                        {!n.read && <Badge variant="default">{t('notifications.unread')}</Badge>}
                      </div>
                      <p className="text-sm leading-5 break-words text-muted-foreground">
                        {n.title}
                      </p>
                      <NotificationLinks notification={n} />
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1 text-xs leading-4 text-muted-foreground">
                      <time
                        className="text-sm leading-5 whitespace-nowrap text-foreground tabular-nums"
                        dateTime={new Date(n.at * 1000).toISOString()}
                        title={formatTime(n.at)}
                      >
                        {formatAgo(n.at, now)}
                      </time>
                      <span className="whitespace-nowrap">{deliveryText(n.delivery)}</span>
                      {n.read && n.readByLogin && (
                        <span className="whitespace-nowrap">
                          {t('notifications.readBy', {
                            login: n.readByLogin,
                            time: formatTime(n.readAt),
                          })}
                        </span>
                      )}
                    </div>
                    {manages && (
                      // The slot stays for read rows: the time column keeps its place.
                      <span className="flex size-8 items-center justify-center">
                        {!n.read && (
                          <IconButton
                            size="sm"
                            label={t('notifications.markRead')}
                            icon={<MailCheck />}
                            disabled={action.busy}
                            onClick={() => markRead(n)}
                          />
                        )}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </QueryView>
    </Page>
  );
}
