import { useState } from 'react';
import { create } from 'zustand';
import { ShieldAlert, TriangleAlert } from 'lucide-react';
import type { ActionPreview } from '@jafari-terminal/shared-types';

import { Dialog, DialogActions } from '../../components/Dialog';
import { toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { Input } from '../../shared/ui/input';
import { EnvironmentBadge } from './environment';

interface Pending {
  preview: ActionPreview;
  /** What the action will do, in words (from the section that asked). */
  notes?: readonly string[];
  resolve: (ok: boolean) => void;
}

const useConfirm = create<{ pending: Pending | null }>(() => ({ pending: null }));

/** Shows the confirmation for an action the engine held back; true = run it. */
export function confirmRemoteAction(
  preview: ActionPreview,
  notes?: readonly string[],
): Promise<boolean> {
  return new Promise((resolve) => {
    // A second request while one is open: the first is declined.
    useConfirm.getState().pending?.resolve(false);
    useConfirm.setState({ pending: { preview, notes, resolve } });
  });
}

function isPreview(v: unknown): v is ActionPreview {
  const p = v as ActionPreview | undefined;
  return !!p && typeof p.command === 'string' && Array.isArray(p.targets);
}

/**
 * Runs a server action the way ТЗ §26 asks: the engine refuses an action
 * that needs confirmation (`remote.confirmation_required`, with the exact
 * command line and its targets); this shows them and, if the user agrees,
 * runs it again with `confirmed`. Resolves `null` when the user declined.
 * `notes` — the consequences in words, shown under the command (optional).
 */
export async function runConfirmed<T>(
  run: (confirmed: boolean) => Promise<T>,
  notes?: readonly string[],
): Promise<T | null> {
  try {
    return await run(false);
  } catch (e) {
    const err = toIpcError(e);
    if (err.code !== 'remote.confirmation_required' || !isPreview(err.details)) throw err;
    if (!(await confirmRemoteAction(err.details, notes))) return null;
    return run(true);
  }
}

/**
 * The confirmation dialog: targets with their environments, the command
 * line, sudo, and for a destructive action on production the server's name
 * typed out (so a reflex click cannot do it).
 */
export function ConfirmOperationHost() {
  const pending = useConfirm((s) => s.pending);
  if (!pending) return null;
  return (
    <ConfirmDialog key={pending.preview.command + pending.preview.preview} pending={pending} />
  );
}

function ConfirmDialog({ pending }: { pending: Pending }) {
  const { preview } = pending;
  const production = preview.targets.some((x) => x.environment === 'production');
  const destructive = preview.danger === 'destructive';
  const mustType = production && destructive ? (preview.targets[0]?.profileName ?? '') : null;
  const [typed, setTyped] = useState('');
  const answer = (ok: boolean) => {
    useConfirm.setState({ pending: null });
    pending.resolve(ok);
  };
  return (
    <Dialog
      open
      width={560}
      title={production ? t('confirm.titleProduction') : t('confirm.title')}
      description={preview.label}
      onClose={() => answer(false)}
      footer={
        <DialogActions
          primary={{
            label: t('confirm.run'),
            destructive: destructive || production,
            disabled: mustType !== null && typed.trim() !== mustType,
            onClick: () => answer(true),
          }}
          cancel={{ label: t('confirm.cancel'), onClick: () => answer(false) }}
        />
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {production && (
          <p className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-destructive">
            <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
            {t('confirm.productionWarning')}
          </p>
        )}
        <div>
          <div className="mb-1 text-caption font-medium text-muted-foreground">
            {t('confirm.targets')}
          </div>
          <ul className="flex flex-col gap-1" aria-label={t('confirm.targets')}>
            {preview.targets.map((x) => (
              <li key={x.sessionId} className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate font-medium" title={x.profileName}>
                  {x.profileName}
                </span>
                <span className="min-w-0 truncate text-muted-foreground" title={x.address}>
                  {x.address}
                </span>
                <EnvironmentBadge env={x.environment} />
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="mb-1 text-caption font-medium text-muted-foreground">
            {t('confirm.command')}
            {preview.sudo && ` · ${t('confirm.sudo')}`}
          </div>
          <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap">
            {preview.preview}
          </pre>
        </div>
        {pending.notes && pending.notes.length > 0 && (
          <ul className="flex flex-col gap-1" data-slot="confirm-notes">
            {pending.notes.map((n) => (
              <li key={n} className="flex items-start gap-2">
                <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden />
                <span>{n}</span>
              </li>
            ))}
          </ul>
        )}
        {destructive && (
          <p className="flex items-center gap-2 text-warning-foreground dark:text-warning">
            <TriangleAlert size={16} aria-hidden />
            {t('confirm.destructive')}
          </p>
        )}
        {mustType !== null && (
          <label className="flex flex-col gap-1">
            <span className="text-caption text-muted-foreground">
              {t('confirm.typeName', { name: mustType })}
            </span>
            <Input
              data-autofocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
        )}
      </div>
    </Dialog>
  );
}
