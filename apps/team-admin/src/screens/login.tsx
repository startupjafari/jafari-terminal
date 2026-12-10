import { useMemo, useState, type FormEvent } from 'react';
import type {
  LocalLoginResponse,
  TotpEnrollment,
  WebauthnLoginChallenge,
} from '@jafari-terminal/shared-types/team';

import { errorMessage, isApiError } from '../api/errors';
import { MOCK_MODE } from '../api';
import { routes } from '../api/routes';
import { useApi } from '../app/api-context';
import { useSession } from '../app/session';
import { AppearanceControls } from '../app/shell';
import { CodeBlock } from '../components/copy';
import { Field } from '../components/field';
import { t } from '../i18n';
import { defaultAuthenticator, type Authenticator } from '../lib/webauthn';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/** `MIN_PASSWORD_LEN` of the server. */
const PASSWORD_MIN = 12;

/**
 * What the form asks for next, as the server's `LocalLoginResponse.status`
 * dictates: the password first, then (first sign-in) a new password and the
 * authenticator enrolment, then a code on every sign-in.
 */
type Step = 'credentials' | 'newPassword' | 'totpEnroll' | 'totp';

function redirect(url: string) {
  window.location.assign(url);
}

/**
 * Sign-in to the admin console (SPA route `/signin`).
 *
 * This screen never approves a login started in Jafari Terminal or the CLI:
 * their `verification_url` opens the Team Server's own `/login` page, which
 * shows the request code from the server's database and has Approve and Deny.
 * So `login` in the request is always null here.
 */
export function LoginScreen({
  onRedirect = redirect,
  authenticator: givenAuthenticator,
}: {
  onRedirect?: (url: string) => void;
  /** Security keys; tests hand in a fake one. */
  authenticator?: Authenticator;
}) {
  const api = useApi();
  const authenticator = useMemo(
    () => givenAuthenticator ?? defaultAuthenticator(),
    [givenAuthenticator],
  );
  const { state, refresh } = useSession();
  const meta = 'meta' in state ? state.meta : undefined;

  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [enrollment, setEnrollment] = useState<TotpEnrollment>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  /** The challenge for a security key that came with `totp_required` (single use). */
  const [keyChallenge, setKeyChallenge] = useState<WebauthnLoginChallenge>();
  const [keyWaiting, setKeyWaiting] = useState(false);

  const showError = (e: unknown, codeStep: boolean) => {
    if (isApiError(e, 'unauthorized')) {
      // The server does not say which part was wrong (password or code).
      setError(codeStep ? t('login.totpInvalid') : t('login.badCredentials'));
    } else if (isApiError(e, 'rate_limited')) {
      setError(t('login.locked'));
    } else {
      setError(errorMessage(e));
    }
  };

  /** One `POST /api/v1/auth/local`; moves the form to whatever the server asks next. */
  const signIn = async (withPassword: string, code: string | null) => {
    setBusy(true);
    setError(undefined);
    try {
      const answer = await api.loginLocal({
        email: email.trim(),
        password: withPassword,
        totp: code,
        login: null,
      });
      await follow(answer);
    } catch (e) {
      showError(e, code !== null);
    } finally {
      setBusy(false);
    }
  };

  /** Moves the form to whatever a sign-in answer asks next. */
  const follow = async (answer: LocalLoginResponse) => {
    switch (answer.status) {
      case 'ok':
        await refresh();
        break;
      case 'password_change_required':
        setNotice(undefined);
        setStep('newPassword');
        break;
      case 'totp_enroll_required':
        setEnrollment(answer.totpEnrollment ?? undefined);
        setTotp('');
        setStep('totpEnroll');
        break;
      case 'totp_required':
        setTotp('');
        setKeyChallenge(answer.webauthn);
        setStep('totp');
        break;
      case 'confirm_required':
      case 'approved':
        // Both answer the approval of a Terminal/CLI login (`login` set,
        // the person types the code their app shows): that flow lives on the
        // Team Server's own /login page, never here.
        setError(t('login.notHere'));
        break;
      default:
        setError(t('error.unknown'));
    }
  };

  /** The second factor with a security key instead of the code. */
  const signInWithKey = async () => {
    const challenge = keyChallenge;
    if (!challenge) return;
    // One challenge, one attempt: the next one comes with «Start over».
    setKeyChallenge(undefined);
    setBusy(true);
    setError(undefined);
    let credential;
    setKeyWaiting(true);
    try {
      credential = await authenticator.get(challenge.publicKey);
    } catch {
      setError(t('login.key.failed'));
      setBusy(false);
      return;
    } finally {
      setKeyWaiting(false);
    }
    try {
      await follow(await api.loginWebauthn({ email: email.trim(), credential }));
    } catch (e) {
      if (isApiError(e, 'unauthorized')) setError(t('login.key.refused'));
      else showError(e, true);
    } finally {
      setBusy(false);
    }
  };

  const onCredentials = (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError(t('login.fillBoth'));
      return;
    }
    setNotice(undefined);
    void signIn(password, null);
  };

  const onNewPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (nextPassword.length < PASSWORD_MIN) {
      setError(t('login.newPassword.short'));
      return;
    }
    if (nextPassword !== repeatPassword) {
      setError(t('login.newPassword.mismatch'));
      return;
    }
    if (nextPassword === password) {
      setError(t('login.newPassword.same'));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.changeLocalPassword({
        email: email.trim(),
        currentPassword: password,
        newPassword: nextPassword,
        totp: null,
      });
    } catch (err) {
      showError(err, false);
      setBusy(false);
      return;
    }
    const changed = nextPassword;
    setPassword(changed);
    setNextPassword('');
    setRepeatPassword('');
    setNotice(t('login.newPassword.done'));
    setStep('credentials');
    // Sign in with the new password straight away: the next step is the second factor.
    await signIn(changed, null);
  };

  const onCode = (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(totp)) {
      setError(t('login.totpFormat'));
      return;
    }
    void signIn(password, totp);
  };

  const startOver = () => {
    setStep('credentials');
    setPassword('');
    setNextPassword('');
    setRepeatPassword('');
    setTotp('');
    setEnrollment(undefined);
    setKeyChallenge(undefined);
    setError(undefined);
    setNotice(undefined);
  };

  const startSso = () => {
    if (MOCK_MODE) {
      setError(t('login.ssoMock'));
      return;
    }
    onRedirect(routes.OIDC_START);
  };

  const localEnabled = meta?.localLoginEnabled ?? true;
  const oidcEnabled = meta?.oidcEnabled ?? false;

  const alert = error && (
    <p role="alert" className="text-body text-destructive">
      {error}
    </p>
  );
  const codeField = (
    <Field label={t('login.totp')} hint={t('login.totpHint')}>
      {({ id, describedBy }) => (
        <Input
          id={id}
          name="totp"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          maxLength={6}
          aria-describedby={describedBy}
          className="font-mono tracking-widest"
          value={totp}
          onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))}
        />
      )}
    </Field>
  );
  const back = (
    <Button type="button" variant="ghost" disabled={busy} onClick={startOver}>
      {t('login.startOver')}
    </Button>
  );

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
          <h1 className="text-title">{t('login.title')}</h1>
        </header>

        {step === 'credentials' && (
          <>
            {localEnabled && (
              <form className="flex flex-col gap-3" onSubmit={onCredentials} noValidate>
                {notice && (
                  <p role="status" className="text-body text-muted-foreground">
                    {notice}
                  </p>
                )}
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
                {alert}
                <Button type="submit" size="xl" loading={busy}>
                  {t('login.submit')}
                </Button>
              </form>
            )}
            {!localEnabled && alert}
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
                  {t('login.sso')}
                </Button>
              </>
            )}
            {!localEnabled && !oidcEnabled && (
              <p role="alert" className="text-body text-destructive">
                {t('login.noMethods')}
              </p>
            )}
            {MOCK_MODE && <MockHint />}
          </>
        )}

        {step === 'newPassword' && (
          <form className="flex flex-col gap-3" onSubmit={(e) => void onNewPassword(e)} noValidate>
            <p className="text-body">{t('login.newPassword.lead')}</p>
            <Field label={t('login.newPassword.next')} hint={t('login.newPassword.hint')}>
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  type="password"
                  name="new-password"
                  autoComplete="new-password"
                  autoFocus
                  aria-describedby={describedBy}
                  value={nextPassword}
                  onChange={(e) => setNextPassword(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('login.newPassword.repeat')}>
              {({ id }) => (
                <Input
                  id={id}
                  type="password"
                  name="repeat-password"
                  autoComplete="new-password"
                  value={repeatPassword}
                  onChange={(e) => setRepeatPassword(e.target.value)}
                />
              )}
            </Field>
            {alert}
            <Button type="submit" size="xl" loading={busy}>
              {t('login.newPassword.submit')}
            </Button>
            {back}
          </form>
        )}

        {step === 'totpEnroll' && (
          <form className="flex flex-col gap-3" onSubmit={onCode} noValidate>
            <p className="text-body">{t('login.enroll.lead')}</p>
            {enrollment && (
              <section
                aria-label={t('login.enroll.secret')}
                className="flex flex-col gap-2 rounded-lg border border-border p-3"
              >
                <p className="text-caption text-muted-foreground">{t('login.enroll.secret')}</p>
                <CodeBlock value={enrollment.secret} copyLabel={t('login.enroll.copySecret')} />
                <p className="text-caption text-muted-foreground">{t('login.enroll.url')}</p>
                <CodeBlock value={enrollment.otpauthUrl} copyLabel={t('login.enroll.copyUrl')} />
                <p className="text-caption text-muted-foreground">{t('login.enroll.hint')}</p>
              </section>
            )}
            {codeField}
            {alert}
            <Button type="submit" size="xl" loading={busy}>
              {t('login.enroll.submit')}
            </Button>
            {back}
          </form>
        )}

        {step === 'totp' && (
          <form className="flex flex-col gap-3" onSubmit={onCode} noValidate>
            <p className="text-body">{t('login.totpRequired')}</p>
            {codeField}
            {alert}
            <Button type="submit" size="xl" loading={busy}>
              {t('login.submit')}
            </Button>
            {keyChallenge && authenticator.available() && (
              <Button
                type="button"
                variant="outline"
                size="xl"
                disabled={busy}
                onClick={() => void signInWithKey()}
              >
                {t('login.key.use')}
              </Button>
            )}
            {keyWaiting && (
              <p role="status" className="text-body text-muted-foreground">
                {t('login.key.waiting')}
              </p>
            )}
            {back}
          </form>
        )}
      </main>
      <p className="mt-4 text-caption text-subtle-foreground">
        {meta ? `Jafari Team Server ${meta.serverVersion}` : ''}
      </p>
    </div>
  );
}

function MockHint() {
  return (
    <div className="rounded-lg border border-dashed border-border p-3 text-caption text-muted-foreground">
      <p className="font-medium text-foreground">{t('login.mock.title')}</p>
      <p>{t('login.mock.accounts')}</p>
      <ul className="mt-1 font-mono">
        <li>olga@acme.example — owner</li>
        <li>timur@acme.example — admin</li>
        <li>aigerim@acme.example — auditor</li>
        <li>alice@acme.example — member</li>
        <li>erlan@acme.example — {t('login.mock.firstSignIn')}</li>
      </ul>
      <p className="mt-1">{t('login.mock.password')}</p>
    </div>
  );
}
