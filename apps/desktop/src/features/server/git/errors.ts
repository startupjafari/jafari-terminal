import type { GitActionResult } from '@jafari-terminal/shared-types';

import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { toast } from '../../../stores/toasts';

const CODES: Record<string, MessageKey> = {
  'git.not_installed': 'git.err.notInstalled',
  'git.dubious_ownership': 'git.err.dubiousOwnership',
  'git.not_repository': 'git.err.notRepository',
  'git.no_such_path': 'git.err.noSuchPath',
  'git.permission_denied': 'git.err.permissionDenied',
};

/** Git's failure in the UI language, with git's own words where they help. */
export function describeGitError(e: unknown): string {
  const err = toIpcError(e);
  const key = CODES[err.code];
  if (key) return `${t(key)}\n${err.message}`.trim();
  if (err.code === 'git.failed') return err.message;
  return describeError(e);
}

/** Reports an action's result: git's output on failure, a short note on success. */
export function reportAction(r: GitActionResult | null, done: MessageKey): boolean {
  if (!r) return false; // declined in the confirmation
  if (r.ok) {
    toast.success(t(done));
    return true;
  }
  toast.error(r.output.trim() || t('git.err.failedExit', { code: r.exitCode ?? '?' }));
  return false;
}
