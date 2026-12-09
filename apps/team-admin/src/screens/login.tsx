import { useState, type FormEvent } from 'react';
import { CheckCircle2, ShieldAlert, XCircle } from 'lucide-react';

import { errorMessage, isApiError } from '../api/errors';
import { MOCK_MODE } from '../api';
import { oidcStartUrl } from '../api/routes';
import { useApi } from '../app/api-context';
import { homePath } from '../app/nav';
import { navigate } from '../app/router';
import { useSession } from '../app/session';
import { AppearanceControls } from '../app/shell';
import { Field } from '../components/field';
import { t } from '../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/** What `/login?login=<id>&code=<userCode>` asks this page to do. */
export interface PendingLogin {
  /** Id of the Terminal/CLI login being approved. */
  login: string;
  /**
   * The short code the client shows. The contract has no call that returns it
   * for a login id, so it is read from the URL when the server puts it there
   * (CONTRACT GAPS); null means the page cannot show it.
   */
  userCode: string | null;
}

export function pendingLoginFromSearch(search: URLSearchParams): PendingLogin | null {
  const login = search.get('login');
  if (!login) return null;
  const code = search.get('code');
  // Only what a user code can look like: this text is displayed prominently.
  const userCode = code && /^[A-Za-z0-9-]{4,16}$/.test(code) ? code.toUpperCase() : null;
  return { login, userCode };
}

type Step = 'credentials' | 'confirm' | 'approved' | 'denied';

function redirect(url: string) {
  window.location.assign(url);
}

/**
 * Sign-in page. Two jobs:
 * - plain `/login`: sign this browser in to the admin console;
 * - `/login?login=<id>`: approve a login started in Jafari Terminal or the CLI.
 *   The person sees the code, enters credentials, and then explicitly approves
 *   or denies; nothing is sent to the server before «Approve».
 */
export function LoginScreen({
  pending,
  onRedirect = redirect,
}: {
  pending: PendingLogin | null;
  onRedirect?: (url: string) => void;
}) {
  const api = useApi();
  const { state, refresh } = useSession();
  const meta = 'meta' in state ? state.meta : undefined;

  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [totpShown, setTotpShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.loginLocal({
        email: email.trim(),
        password,
        totp: totpShown && totp.trim() ? totp.trim() : null,
        login: pending?.login ?? null,
      });
      if (pending) {
        setStep('approved');
        // The same answer signs this browser in; pick the session up quietly.
        void refresh();
      } else {
        await refresh();
      }
    } catch (e) {
      if (isApiError(e, 'totp_required')) {
        setTotpShown(true);
        setError(t('login.totpRequired'));
      } else if (isApiError(e, 'totp_invalid')) {
        setTotpShown(true);
        setError(t('login.totpInvalid'));
      } else if (isApiError(e, 'unauthorized')) {
        setError(t('login.badCredentials'));
      } else {
        setError(errorMessage(e));
      }
      setStep('credentials');
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError(t('login.fillBoth'));
      return;
    }
    setError(undefined);
    if (pending) setStep('confirm');
    else void submit();
  };

  const startSso = () => {
    if (MOCK_MODE) {
      setError(t('login.ssoMock'));
      return;
    }
    onRedirect(oidcStartUrl(pending?.login));
  };

  const localEnabled = meta?.localLoginEnabled ?? true;
  const oidcEnabled = meta?.oidcEnabled ?? false;

  return (
    <div className="flex h-full min-h-0 w-full flex-col items-center overflow-y-auto bg-background p-4">
      <div className="flex w-full max-w-md justify-end">
        <AppearanceControls />
      </div>
      <main className="my-auto flex w-full max-w-md flex-col gap-4 rounded-xl border border-border bg-card p-6">
        <header className="flex flex-col gap-1">
          <p className="text-caption text-muted-foreground">
            {meta ? meta.spaceName : 'Jafari Terminal Teams'}
          </p>
          <h1 className="text-title">{pending ? t('login.approve.title') : t('login.title')}</h1>
        </header>

        {pending && step !== 'approved' && step !== 'denied' && <PendingNotice pending={pending} />}

        {step === 'credentials' && (
          <>
            {localEnabled && (
              <form className="flex flex-col gap-3" onSubmit={onSubmit} noValidate>
                <Field label={t('login.email')}>
                  {({ id }) => (
                    <Input
                      id={id}
                      type="email"
                      name="email"
                      autoComplete="username"
                      autoFocus
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('login.password')}>
                  {({ id }) => (
                    <Input
                      id={id}
                      type="password"
                      name="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  )}
                </Field>
                {totpShown ? (
                  <Field label={t('login.totp')} hint={t('login.totpHint')}>
                    {({ id, describedBy }) => (
                      <Input
                        id={id}
                        name="totp"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={8}
                        aria-describedby={describedBy}
                        className="font-mono tracking-widest"
                        value={totp}
                        onChange={(e) => setTotp(e.target.value.replace(/\s/g, ''))}
                      />
                    )}
                  </Field>
                ) : (
                  <button
                    type="button"
                    className="self-start text-caption text-primary underline-offset-4 outline-none hover:underline focus-visible:underline"
                    onClick={() => setTotpShown(true)}
                  >
                    {t('login.haveTotp')}
                  </button>
                )}
                {error && (
                  <p role="alert" className="text-body text-destructive">
                    {error}
                  </p>
                )}
                <Button type="submit" size="xl" loading={busy}>
                  {pending ? t('login.continue') : t('login.submit')}
                </Button>
              </form>
            )}
            {!localEnabled && error && (
              <p role="alert" className="text-body text-destructive">
                {error}
              </p>
            )}
            {oidcEnabled && (
              <>
                {localEnabled && (
                  <div className="flex items-center gap-3 text-caption text-muted-foreground">
                    <span className="h-px flex-1 bg-border" />
                    {t('login.or')}
                    <span className="h-px flex-1 bg-border" />
                  </div>
                )}
                <Button type="button" variant="outline" size="xl" onClick={startSso}>
                  {pending ? t('login.approve.sso') : t('login.sso')}
                </Button>
                {pending && (
                  <p className="text-caption text-muted-foreground">{t('login.approve.ssoHint')}</p>
                )}
              </>
            )}
            {!localEnabled && !oidcEnabled && (
              <p role="alert" className="text-body text-destructive">
                {t('login.noMethods')}
              </p>
            )}
            {pending && (
              <Button type="button" variant="ghost" onClick={() => setStep('denied')}>
                {t('login.approve.deny')}
              </Button>
            )}
            {MOCK_MODE && <MockHint />}
          </>
        )}

        {pending && step === 'confirm' && (
          <div className="flex flex-col gap-3">
            <p className="text-body">{t('login.approve.question', { email: email.trim() })}</p>
            <p className="text-caption text-muted-foreground">{t('login.approve.effect')}</p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setStep('denied')}
              >
                {t('login.approve.deny')}
              </Button>
              <Button type="button" loading={busy} onClick={() => void submit()}>
                {t('login.approve.confirm')}
              </Button>
            </div>
          </div>
        )}

        {step === 'approved' && (
          <div role="status" className="flex flex-col items-start gap-3">
            <p className="flex items-center gap-2 text-heading text-success">
              <CheckCircle2 className="size-(--icon-lg)" aria-hidden />
              {t('login.approve.done')}
            </p>
            <p className="text-body text-muted-foreground">{t('login.approve.doneHint')}</p>
            {state.status === 'signedIn' && (
              <Button variant="outline" onClick={() => navigate(homePath(state.me.member.role))}>
                {t('login.approve.openConsole')}
              </Button>
            )}
          </div>
        )}

        {step === 'denied' && (
          <div role="status" className="flex flex-col items-start gap-3">
            <p className="flex items-center gap-2 text-heading">
              <XCircle className="size-(--icon-lg) text-destructive" aria-hidden />
              {t('login.approve.denied')}
            </p>
            <p className="text-body text-muted-foreground">{t('login.approve.deniedHint')}</p>
            <Button
              variant="outline"
              onClick={() => {
                setPassword('');
                setTotp('');
                setStep('credentials');
              }}
            >
              {t('login.approve.back')}
            </Button>
          </div>
        )}
      </main>
      <p className="mt-4 text-caption text-subtle-foreground">
        {meta ? `Jafari Team Server ${meta.serverVersion}` : ''}
      </p>
    </div>
  );
}

function PendingNotice({ pending }: { pending: PendingLogin }) {
  return (
    <section
      aria-label={t('login.approve.codeLabel')}
      className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
    >
      <p className="flex items-start gap-2 text-body">
        <ShieldAlert className="mt-0.5 size-(--icon) shrink-0 text-warning" aria-hidden />
        {t('login.approve.lead')}
      </p>
      {pending.userCode ? (
        <>
          <p className="text-caption text-muted-foreground">{t('login.approve.codeLabel')}</p>
          <p
            data-testid="user-code"
            className="rounded-lg bg-card px-3 py-2 text-center font-mono text-display tracking-[0.2em]"
          >
            {pending.userCode}
          </p>
          <p className="text-caption text-muted-foreground">{t('login.approve.codeHint')}</p>
        </>
      ) : (
        <p className="text-caption text-muted-foreground">{t('login.approve.noCode')}</p>
      )}
    </section>
  );
}

function MockHint() {
  return (
    <div className="rounded-lg border border-dashed border-border p-3 text-caption text-muted-foreground">
      <p className="font-medium text-foreground">{t('login.mock.title')}</p>
      <p>{t('login.mock.accounts')}</p>
      <ul className="mt-1 font-mono">
        <li>olga@acme.example — owner</li>
        <li>timur@acme.example — admin, TOTP 123456</li>
        <li>aigerim@acme.example — auditor</li>
        <li>alice@acme.example — member</li>
      </ul>
      <p className="mt-1">{t('login.mock.password')}</p>
    </div>
  );
}
