import type { FileEntry } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { t } from '../../../shared/i18n';
import { linkItem, terminalItem } from './links';
import { isLogFile } from './model';

/** Certificate and key store files «Сертификаты» reads (ТЗ §14). */
const CERT_FILE = /\.(pem|crt|cer|der|p7b|p7c|p12|pfx|jks|keystore|csr)$/i;

/**
 * The server panel's links (ТЗ §32): a shell in the folder, the file's
 * permissions in «Пользователи», its repository in Git, a log in the Log
 * Viewer, a certificate in «Сертификаты».
 */
export function filesLinks(
  tabId: string,
  sessionId: string,
  { entry, dir }: { entry: FileEntry | null; dir: string },
): CtxItem[] {
  const real = entry && entry.name !== '..' && entry.path.startsWith('/') ? entry : null;
  const target = real?.path ?? dir;
  if (!target.startsWith('/')) return [];
  const folder = real?.kind === 'dir' ? real.path : dir;
  const file = real && real.kind !== 'dir' ? real.path : null;
  return [
    terminalItem(tabId, sessionId, folder),
    linkItem(tabId, sessionId, { section: 'users', path: target }, t('links.permissions')),
    linkItem(tabId, sessionId, { section: 'git', path: target }, t('links.openInGit')),
    file !== null &&
      isLogFile(file) &&
      linkItem(
        tabId,
        sessionId,
        { section: 'logs', source: { type: 'file', path: file } },
        t('links.openLog'),
      ),
    file !== null &&
      CERT_FILE.test(file) &&
      linkItem(tabId, sessionId, { section: 'certs', path: file }, t('links.openCert')),
  ];
}
