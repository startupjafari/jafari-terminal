import { useMemo, useState, type FormEvent } from 'react';
import { Fingerprint, KeyRound, ScrollText, UserCheck } from 'lucide-react';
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
import { AuthLayout } from '../components/auth-layout';
import { CodeBlock } from '../components/copy';
import { Field } from '../components/field';
import { t } from '../i18n';
import { defaultAuthenticator, type Authenticator } from '../lib/webauthn';
import { Alert, AlertDescription } from '../ui/alert';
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
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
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
          className="text-center font-mono tracking-[0.5em]"
          value={totp}
          onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))}
        />
      )}
    </Field>
  );
  const back = (
    <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={startOver}>
      {t('login.startOver')}
    </Button>
  );

  const product = t('login.brand.product');
  const heading: Record<Step, { title: string; lead: string }> = {
    credentials: { title: t('login.title'), lead: t('login.lead') },
    newPassword: { title: t('login.step.newPassword'), lead: t('login.newPassword.lead') },
    totpEnroll: { title: t('login.step.totpEnroll'), lead: t('login.enroll.lead') },
    totp: { title: t('login.step.totp'), lead: t('login.totpRequired') },
  };

  return (
    <AuthLayout
      product={product}
      title={meta ? meta.spaceName : product}
      subtitle={t('login.brand.subtitle')}
      points={[
        { icon: KeyRound, text: t('login.brand.point.certs') },
        { icon: UserCheck, text: t('login.brand.point.approvals') },
        { icon: ScrollText, text: t('login.brand.point.audit') },
      ]}
      controls={<AppearanceControls />}
      footer={meta ? `Jafari Team Server ${meta.serverVersion}` : ''}
    >
      <header className="flex flex-col items-center gap-2 text-center">
        <p className="text-xs leading-4 font-medium tracking-wide text-muted-foreground uppercase">
          {meta ? meta.spaceName : product}
        </p>
        <h1 className="text-xl leading-7 font-bold text-balance">{heading[step].title}</h1>
        <p className="text-sm leading-5 text-pretty text-muted-foreground">{heading[step].lead}</p>
      </header>

      {step === 'credentials' && (
        <>
          {localEnabled && (
            <form className={FORM} onSubmit={onCredentials} noValidate>
              {notice && (
                <Alert variant="success" role="status">
                  <AlertDescription>{notice}</AlertDescription>
                </Alert>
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
              <Button type="submit" className="w-full" loading={busy}>
                {t('login.submit')}
              </Button>
            </form>
          )}
          {!localEnabled && alert}
          {oidcEnabled && (
            <>
              {localEnabled && (
                <div className="flex items-center gap-3 text-xs leading-4 text-muted-foreground">
                  <span className="h-px flex-1 bg-border" />
                  {t('login.or')}
                  <span className="h-px flex-1 bg-border" />
                </div>
              )}
              <Button type="button" variant="outline" className="w-full" onClick={startSso}>
                {t('login.sso')}
              </Button>
            </>
          )}
          {!localEnabled && !oidcEnabled && (
            <Alert variant="destructive">
              <AlertDescription>{t('login.noMethods')}</AlertDescription>
            </Alert>
          )}
          {MOCK_MODE && <MockHint />}
        </>
      )}

      {step === 'newPassword' && (
        <form className={FORM} onSubmit={(e) => void onNewPassword(e)} noValidate>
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
          <div className={ACTIONS}>
            <Button type="submit" className="w-full" loading={busy}>
              {t('login.newPassword.submit')}
            </Button>
            {back}
          </div>
        </form>
      )}

      {step === 'totpEnroll' && (
        <form className={FORM} onSubmit={onCode} noValidate>
          {enrollment && (
            <section aria-label={t('login.enroll.secret')} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <p className="text-sm leading-5 font-medium">{t('login.enroll.secret')}</p>
                <CodeBlock value={enrollment.secret} copyLabel={t('login.enroll.copySecret')} />
              </div>
              <div className="flex flex-col gap-1.5">
                <p className="text-sm leading-5 font-medium">{t('login.enroll.url')}</p>
                <CodeBlock value={enrollment.otpauthUrl} copyLabel={t('login.enroll.copyUrl')} />
                <p className="text-xs leading-4 text-pretty text-muted-foreground">
                  {t('login.enroll.hint')}
                </p>
              </div>
            </section>
          )}
          {codeField}
          {alert}
          <div className={ACTIONS}>
            <Button type="submit" className="w-full" loading={busy}>
              {t('login.enroll.submit')}
            </Button>
            {back}
          </div>
        </form>
      )}

      {step === 'totp' && (
        <form className={FORM} onSubmit={onCode} noValidate>
          {codeField}
          {alert}
          {keyWaiting && (
            <Alert variant="info" role="status">
              <AlertDescription>{t('login.key.waiting')}</AlertDescription>
            </Alert>
          )}
          <div className={ACTIONS}>
            <Button type="submit" className="w-full" loading={busy}>
              {t('login.submit')}
            </Button>
            {keyChallenge && authenticator.available() && (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={busy}
                onClick={() => void signInWithKey()}
              >
                <Fingerprint aria-hidden />
                {t('login.key.use')}
              </Button>
            )}
            {back}
          </div>
        </form>
      )}
    </AuthLayout>
  );
}

/** Fields of a step: 16 px apart, like every form of the console. */
const FORM = 'flex flex-col gap-4';
/** Buttons of a step: full width, one under another, 8 px apart. */
const ACTIONS = 'flex flex-col gap-2';

const MOCK_ACCOUNTS = [
  ['olga@acme.example', 'owner'],
  ['timur@acme.example', 'admin'],
  ['aigerim@acme.example', 'auditor'],
  ['alice@acme.example', 'member'],
] as const;

function MockHint() {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border bg-muted/40 p-4 text-xs leading-4 text-muted-foreground">
      <p className="text-center font-medium text-pretty text-foreground">{t('login.mock.title')}</p>
      <p className="sr-only">{t('login.mock.accounts')}</p>
      <ul className="flex flex-col gap-1 font-mono">
        {MOCK_ACCOUNTS.map(([login, role]) => (
          <li key={login} className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-foreground">{login}</span>
            <span className="shrink-0">{role}</span>
          </li>
        ))}
        <li className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-foreground">erlan@acme.example</span>
          <span className="shrink-0 font-sans">{t('login.mock.firstSignInShort')}</span>
        </li>
      </ul>
      <p className="text-center text-pretty">{t('login.mock.passwords')}</p>
    </div>
  );
}
