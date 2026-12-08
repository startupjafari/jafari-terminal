import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, CircleCheck, CircleHelp, Clock, RotateCcw } from 'lucide-react';
import type { ChangeOutcome, ReachState, SudoChoice } from '@jafari-terminal/shared-types';

import { Button, Spinner } from '../../../components/Button';
import { describeError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { toast } from '../../../stores/toasts';
import { firewallApi } from './api';
import { OUTCOME_KEY, secondsLeft } from './model';

export interface Pending {
  token: string;
  /** When the server rolls back, by this computer's clock (ms). */
  deadlineLocal: number;
  watchdog: string | null;
}

/**
 * The window after a firewall change (ТЗ §15 «безопасный откат»): a
 * countdown to the server's automatic rollback, a check that a NEW TCP
 * connection to the SSH port still opens from here, and the two answers.
 * Doing nothing is safe: the server restores the saved rules by itself.
 */
export function SafeChange({
  sessionId,
  pending,
  sudo,
  onDone,
}: {
  sessionId: string;
  pending: Pending;
  sudo: SudoChoice;
  /** The change was confirmed, rolled back, or its window ran out. */
  onDone: (outcome: ChangeOutcome['state'] | 'expired') => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<'confirm' | 'rollback' | null>(null);
  const [reach, setReach] = useState<ReachState | 'probing' | null>(null);
  const done = useRef(false);
  const left = secondsLeft(pending.deadlineLocal, now);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  const probe = async () => {
    setReach('probing');
    try {
      setReach(await firewallApi.probeSsh(sessionId));
    } catch {
      setReach('unreachable');
    }
  };

  // One check right away (after the rules settle).
  useEffect(() => {
    const id = window.setTimeout(() => void probe(), 1200);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.token]);

  useEffect(() => {
    if (left === 0 && !done.current && !busy) {
      done.current = true;
      // Give the server's watchdog a moment before reading the rules again.
      const id = window.setTimeout(() => onDone('expired'), 2500);
      return () => window.clearTimeout(id);
    }
  }, [left, busy, onDone]);

  const answer = async (kind: 'confirm' | 'rollback') => {
    setBusy(kind);
    try {
      const o =
        kind === 'confirm'
          ? await firewallApi.confirm(sessionId, pending.token, sudo)
          : await firewallApi.rollback(sessionId, pending.token, sudo);
      const msg = t(OUTCOME_KEY[o.state]);
      if (o.state === 'confirmed') toast.success(msg);
      else toast.info(o.output ? `${msg}\n${o.output}` : msg);
      done.current = true;
      onDone(o.state);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const reachLine = (() => {
    switch (reach) {
      case 'probing':
        return (
          <span className="flex items-center gap-1">
            <Spinner />
            {t('fw.pending.probing')}
          </span>
        );
      case 'reachable':
        return (
          <span className="flex items-center gap-1 text-success">
            <CircleCheck size={16} aria-hidden />
            {t('fw.pending.reachable')}
          </span>
        );
      case 'unreachable':
        return (
          <span className="flex items-center gap-1 text-destructive">
            <CircleAlert size={16} aria-hidden />
            {t('fw.pending.unreachable')}
          </span>
        );
      case 'notTestable':
        return (
          <span className="flex items-center gap-1">
            <CircleHelp size={16} aria-hidden />
            {t('fw.pending.notTestable')}
          </span>
        );
      default:
        return null;
    }
  })();

  return (
    <section
      role="alert"
      aria-label={t('fw.pending.title')}
      className={cn(
        'flex flex-col gap-2 rounded-lg px-3 py-2 ring-1',
        reach === 'unreachable'
          ? 'bg-destructive/10 ring-destructive/40'
          : 'bg-warning/10 ring-warning/40',
      )}
    >
      <div className="flex flex-wrap items-center gap-3">
        <Clock size={16} className="shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-label">{t('fw.pending.title')}</p>
          <p className="text-caption text-muted-foreground tabular-nums">
            {left > 0 ? t('fw.pending.countdown', { s: left }) : t('fw.pending.expired')}
            {pending.watchdog &&
              ` · ${t('fw.pending.watchdog', {
                kind: t(
                  pending.watchdog === 'systemd'
                    ? 'fw.pending.watchdog.systemd'
                    : 'fw.pending.watchdog.sleep',
                ),
              })}`}
          </p>
        </div>
        <Button size="sm" onClick={() => void probe()} disabled={reach === 'probing'}>
          {t('fw.pending.probe')}
        </Button>
        <Button
          size="sm"
          icon={<RotateCcw size={16} />}
          disabled={busy !== null || left === 0}
          busy={busy === 'rollback'}
          onClick={() => void answer('rollback')}
        >
          {t('fw.pending.rollback')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon={<Check size={16} />}
          disabled={busy !== null || left === 0}
          busy={busy === 'confirm'}
          onClick={() => void answer('confirm')}
        >
          {t('fw.pending.confirm')}
        </Button>
      </div>
      {reachLine && <div className="text-caption">{reachLine}</div>}
    </section>
  );
}
