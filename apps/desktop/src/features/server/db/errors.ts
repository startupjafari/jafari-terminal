import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';

const CODES: Record<string, MessageKey> = {
  'db.no_client': 'db.err.noClient',
  'db.connect_failed': 'db.err.connectFailed',
  'db.auth_failed': 'db.err.authFailed',
  'db.read_only': 'db.err.readOnly',
  'db.client_command': 'db.err.clientCommand',
  'db.unterminated': 'db.err.unterminated',
  'db.redis_refused': 'db.err.redisRefused',
  'db.unsupported': 'db.err.unsupported',
  'db.permission_or_failed': 'db.err.permission',
  'secrets.vault_locked': 'db.err.vaultLocked',
  'secrets.vault_missing': 'db.err.vaultLocked',
  'secrets.no_storage': 'db.err.vaultLocked',
};

/** A database error in the UI language, with the server's own words. */
export function describeDbError(e: unknown): string {
  const err = toIpcError(e);
  const key = CODES[err.code];
  if (key) return `${t(key)}\n${err.message}`.trim();
  if (err.code === 'db.failed') return err.message;
  return describeError(e);
}
