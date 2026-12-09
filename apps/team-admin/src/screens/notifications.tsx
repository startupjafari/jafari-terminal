import { useState } from 'react';
import { Bell, CheckCheck, MailCheck } from 'lucide-react';
import type { Notification } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { canManage } from '../app/nav';
import { useMe } from '../app/session';
import { SeverityBadge } from '../components/badges';
import { ToggleRow } from '../components/field';
import { NotificationLinks } from '../components/notification-bits';
import { Page, QueryView } from '../components/page';
import { hasMessage, t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import {
  NOTIFICATION_KINDS,
  notificationTitle,
  severityOf,
  unreadCount,
} from '../lib/notifications';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ToggleSwitch } from '../ui/toggle-switch';

const ANY = '__any';
const POLL_MS = 30_000;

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
    void action.run(() => api.readNotification(n.id)).then((ok) => {
      if (ok) {
        query.reload();
        refreshCounts();
      }
    });

  return (
    <Page
      title={t('nav.notifications')}
      subtitle={t('notifications.subtitle')}
      actions={
        <>
          <Select value={kind || ANY} onValueChange={(v) => setKind(v === ANY ? '' : v)}>
            <SelectTrigger className="w-60" aria-label={t('notifications.filter.kind')}>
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
          <ToggleRow
            htmlFor="notifications-unread"
            label={t('notifications.filter.unread')}
            control={
              <ToggleSwitch
                id="notifications-unread"
                checked={unreadOnly}
                onChange={setUnreadOnly}
              />
            }
          />
          {manages && (
            <Button
              variant="outline"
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
          )}
        </>
      }
    >
      {!manages && <p className="text-caption text-muted-foreground">{t('notifications.readOnly')}</p>}
      <QueryView
        query={query}
        isEmpty={(list) => list.length === 0}
        empty={
          unreadOnly || kind ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => {
                setUnreadOnly(false);
                setKind('');
              }}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
              icon={<Bell />}
              title={t('notifications.empty')}
            />
          )
        }
      >
        {(list) => (
          <ul aria-label={t('nav.notifications')} className="flex flex-col gap-2">
            {list.map((n) => {
              const severity = severityOf(n);
              return (
                <li
                  key={n.id}
                  aria-label={`${notificationTitle(n)}${n.read ? '' : ` · ${t('notifications.unread')}`}`}
                  className={cn(
                    'flex min-w-0 flex-col gap-1 rounded-xl border bg-card px-3 py-2',
                    n.read ? 'border-border' : 'border-l-4',
                    !n.read && severity === 'critical' && 'border-destructive',
                    !n.read && severity === 'warning' && 'border-warning',
                    !n.read && severity === 'info' && 'border-info',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <SeverityBadge severity={severity} />
                    <span className={cn('text-label', !n.read && 'font-semibold')}>
                      {notificationTitle(n)}
                    </span>
                    {!n.read && <Badge variant="default">{t('notifications.unread')}</Badge>}
                    <time
                      className="ml-auto text-caption whitespace-nowrap text-muted-foreground"
                      dateTime={new Date(n.at * 1000).toISOString()}
                      title={formatTime(n.at)}
                    >
                      {formatAgo(n.at, now)}
                    </time>
                    {manages && !n.read && (
                      <IconButton
                        label={t('notifications.markRead')}
                        icon={<MailCheck />}
                        disabled={action.busy}
                        onClick={() => markRead(n)}
                      />
                    )}
                  </div>
                  <p className="text-body break-words">{n.title}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
                    <NotificationLinks notification={n} />
                    <span className="ml-auto">{deliveryText(n.delivery)}</span>
                    {n.read && n.readByLogin && (
                      <span>
                        {t('notifications.readBy', {
                          login: n.readByLogin,
                          time: formatTime(n.readAt),
                        })}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </QueryView>
    </Page>
  );
}
