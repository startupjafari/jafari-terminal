import type { Notification } from '@jafari-terminal/shared-types/team';

import { Link } from '../app/router';
import { t, type MessageKey } from '../i18n';
import { notificationLinks } from '../lib/notifications';

/** Deep links of a notification: the thing to act on, then its audit trail. */
export function NotificationLinks({ notification }: { notification: Notification }) {
  const links = notificationLinks(notification);
  if (!links.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {links.map((link) => (
        <Link
          key={`${link.target}:${link.to}`}
          to={link.to}
          className="text-caption text-primary underline-offset-4 hover:underline"
        >
          {t(`notifications.link.${link.target}` as MessageKey)}
        </Link>
      ))}
    </span>
  );
}
