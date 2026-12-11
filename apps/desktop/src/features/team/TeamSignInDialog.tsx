import { useRef, useState } from 'react';
import { Clock, Copy, KeyRound, ShieldOff } from 'lucide-react';
import type { TeamLoginInfo, TeamStatus } from '@jafari-terminal/shared-types';

import { Button, IconButton, Spinner } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { describeError, toIpcError } from '../../ipc/errors';
import { teamApi } from '../../ipc/team';
import { t } from '../../shared/i18n';
import { useTeam } from '../../stores/team';
import { toast } from '../../stores/toasts';
import { closeTeamSignIn, useTeamUi } from './ui';
import { parseServerUrl } from './url';

type Step =
  | { name: 'address' }
  | { name: 'code'; login: TeamLoginInfo; browserFailed: boolean }
  | { name: 'pending' }
  | { name: 'disabled' }
  | { name: 'failed'; message: string };

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error(t('team.signIn.clipboardFailed'));
  }
}

/**
 * Signing in to a Team Server (docs/teams/CLIENT_IPC.md, «Вход»): the address,
 * then the code the person types into the browser page (TD-019: the page does
 * not show it) while `team_login_wait` runs, then — when the space wants it — waiting for an administrator to
 * approve the device. Closing the dialog while the browser step is open
 * cancels the sign-in. One per window (`openTeamSignIn`).
 */
export function TeamSignInDialog() {
  const open = useTeamUi((s) => s.signIn);
  const seq = useTeamUi((s) => s.signInSeq);
  // Each opening starts over.
  return <SignInFlow key={seq} open={open} />;
}

function SignInFlow({ open }: { open: boolean }) {
  const status = useTeam((s) => s.status);
  // A space known already (the session ended) is offered.
  const [address, setAddress] = useState(() => useTeam.getState().status?.space?.serverUrl ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [step, setStep] = useState<Step>({ name: 'address' });
  // One sign-in attempt at a time: an answer for an older one is dropped.
  const attempt = useRef(0);

  const close = () => {
    attempt.current += 1;
    closeTeamSignIn();
  };

  const finish = (next: TeamStatus) => {
    useTeam.getState().setStatus(next);
    if (next.device?.status === 'pending') return setStep({ name: 'pending' });
    if (next.device?.status === 'disabled') return setStep({ name: 'disabled' });
    toast.success(t('team.signIn.done', { space: next.space?.spaceName ?? '' }));
    close();
  };

  const wait = async (id: number) => {
    try {
      const next = await teamApi.loginWait();
      if (id === attempt.current) finish(next);
      // Signed in after the dialog went away: the state is still the truth.
      else useTeam.getState().setStatus(next);
    } catch (e) {
      if (id !== attempt.current) return;
      const err = toIpcError(e);
      if (err.code === 'team.login_cancelled') return close();
      if (err.code === 'team.device_pending') return setStep({ name: 'pending' });
      if (err.code === 'team.device_disabled') return setStep({ name: 'disabled' });
      setStep({ name: 'failed', message: describeError(err) });
    }
  };

  const start = async () => {
    const parsed = parseServerUrl(address);
    if (!parsed.ok) {
      setError(t(parsed.error));
      return;
    }
    const id = (attempt.current += 1);
    setBusy(true);
    setError(null);
    try {
      const login = await teamApi.loginStart(parsed.url);
      if (id !== attempt.current) return;
      let browserFailed = false;
      try {
        await teamApi.loginOpenBrowser();
      } catch {
        browserFailed = true;
      }
      if (id !== attempt.current) return;
      setStep({ name: 'code', login, browserFailed });
      void wait(id);
    } catch (e) {
      if (id === attempt.current) setError(describeError(e));
    } finally {
      if (id === attempt.current) setBusy(false);
    }
  };

  const cancelLogin = () => {
    close();
    void teamApi.loginCancel().catch(() => {
      // Nothing was in progress any more.
    });
  };

  const openBrowser = async (login: TeamLoginInfo) => {
    try {
      await teamApi.loginOpenBrowser();
      setStep({ name: 'code', login, browserFailed: false });
    } catch {
      setStep({ name: 'code', login, browserFailed: true });
    }
  };

  const recheck = async () => {
    setChecking(true);
    try {
      const next = await useTeam.getState().sync();
      if (next.device?.status === 'active') {
        toast.success(t('team.signIn.done', { space: next.space?.spaceName ?? '' }));
        close();
      } else if (next.device?.status === 'disabled') setStep({ name: 'disabled' });
      else toast.info(t('team.signIn.pending.still'));
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setChecking(false);
    }
  };

  const unavailable = status?.available === false;
  const space = status?.space?.spaceName ?? '';

  if (step.name === 'address' && unavailable) {
    return (
      <Dialog open={open} title={t('team.signIn.title')} onClose={close} width={480}>
        <Notice
          icon={<ShieldOff size={16} />}
          tone="warning"
          title={t('team.signIn.unavailable.title')}
        >
          <p>{t('team.signIn.unavailable.hint')}</p>
          {status?.unavailableReason && (
            <p className="text-caption text-muted-foreground" data-selectable>
              {t('team.signIn.unavailable.reason', { reason: status.unavailableReason })}
            </p>
          )}
        </Notice>
      </Dialog>
    );
  }

  if (step.name === 'address') {
    return (
      <Dialog open={open} title={t('team.signIn.title')} onClose={close} width={480}>
        <form
          noValidate
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <Field label={t('team.signIn.address')} hint={t('team.signIn.addressHint')} error={error}>
            {(id) => (
              <TextInput
                id={id}
                data-autofocus
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  setError(null);
                }}
                placeholder="https://team.example.com"
                aria-invalid={error ? true : undefined}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                className="font-mono"
              />
            )}
          </Field>
          <DialogActions
            primary={{ label: t('team.signIn.continue'), submit: true, busy }}
            cancel={close}
          />
        </form>
      </Dialog>
    );
  }

  if (step.name === 'code') {
    const { login } = step;
    return (
      <Dialog open={open} title={t('team.signIn.title')} onClose={cancelLogin} width={480}>
        <div className="flex flex-col gap-4 text-body">
          <p>
            <span className="text-muted-foreground">{t('team.signIn.space')}: </span>
            <b>{login.spaceName}</b>
          </p>
          <div className="flex flex-col items-center gap-2 rounded-xl bg-muted px-4 py-4">
            <span className="text-caption text-muted-foreground">{t('team.signIn.code')}</span>
            <div className="flex items-center gap-2">
              <output
                aria-label={t('team.signIn.code')}
                data-selectable
                data-testid="team-user-code"
                className="font-mono text-display tracking-widest text-foreground select-all"
              >
                {login.userCode}
              </output>
              <IconButton
                label={t('team.signIn.copyCode')}
                icon={<Copy />}
                onClick={() => void copy(login.userCode, t('team.signIn.codeCopied'))}
              />
            </div>
          </div>
          <p>{t('team.signIn.codeHint')}</p>
          {step.browserFailed && (
            <p role="alert" className="text-caption text-destructive">
              {t('team.signIn.browserFailed')}
            </p>
          )}
          <p
            className="font-mono text-caption break-all text-muted-foreground"
            data-selectable
            data-testid="team-verification-url"
          >
            {login.verificationUrl}
          </p>
          <p role="status" className="flex items-center gap-2 text-muted-foreground">
            <span className="flex text-primary">
              <Spinner />
            </span>
            {t('team.signIn.waiting')}
          </p>
        </div>
        <DialogActions
          primary={{
            label: t('team.signIn.openBrowser'),
            // Waiting, not a question: Enter must not keep opening browser tabs.
            isDefault: false,
            onClick: () => void openBrowser(login),
          }}
          cancel={cancelLogin}
          extra={
            <Button
              icon={<Copy size={16} />}
              onClick={() => void copy(login.verificationUrl, t('team.signIn.linkCopied'))}
            >
              {t('team.signIn.copyLink')}
            </Button>
          }
        />
      </Dialog>
    );
  }

  if (step.name === 'pending') {
    return (
      <Dialog open={open} title={t('team.signIn.title')} onClose={close} width={480}>
        <Notice icon={<Clock size={16} />} tone="warning" title={t('team.signIn.pending.title')}>
          <p>{t('team.signIn.pending.hint', { space })}</p>
        </Notice>
        <DialogActions
          primary={{
            label: t('team.signIn.pending.check'),
            busy: checking,
            onClick: () => void recheck(),
          }}
          cancel={{ label: t('team.signIn.close'), onClick: close }}
        />
      </Dialog>
    );
  }

  if (step.name === 'disabled') {
    return (
      <Dialog open={open} title={t('team.signIn.title')} onClose={close} width={480}>
        <Notice icon={<ShieldOff size={16} />} tone="error" title={t('team.signIn.disabled.title')}>
          <p>{t('team.signIn.disabled.hint')}</p>
        </Notice>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} title={t('team.signIn.title')} onClose={close} width={480}>
      <Notice icon={<KeyRound size={16} />} tone="error" title={t('team.signIn.failed')}>
        <p>{step.message}</p>
      </Notice>
      <DialogActions
        primary={{
          label: t('team.signIn.retry'),
          onClick: () => {
            setError(null);
            setStep({ name: 'address' });
          },
        }}
        cancel={{ label: t('team.signIn.close'), onClick: close }}
      />
    </Dialog>
  );
}

/** An icon, a heading and a few lines: the dialog's message about a state. */
function Notice({
  icon,
  tone,
  title,
  children,
}: {
  icon: React.ReactNode;
  tone: 'warning' | 'error';
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className="flex gap-3 text-body">
      <span
        aria-hidden
        className={
          tone === 'error'
            ? 'flex size-8 shrink-0 items-center justify-center rounded-xl bg-destructive/10 text-destructive'
            : 'flex size-8 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning'
        }
      >
        {icon}
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-heading text-foreground">{title}</p>
        {children}
      </div>
    </div>
  );
}
