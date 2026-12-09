import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type { SecuritySettings, ServerDiagnostics } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { useMe } from '../app/session';
import { Field, ToggleRow } from '../components/field';
import { Page, QueryView, Section } from '../components/page';
import { PendingChangesNotice, usePendingChanges } from '../components/pending';
import { t, type MessageKey } from '../i18n';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ToggleSwitch } from '../ui/toggle-switch';

/** A number of seconds edited in a bigger unit, with the server's bounds (ops.rs `check_security`). */
interface Limit {
  key: keyof Pick<
    SecuritySettings,
    | 'pendingChangeTtlSecs'
    | 'accessRequestTtlSecs'
    | 'revocationLagSecs'
    | 'agentSilenceSecs'
    | 'breakGlassTtlDays'
  >;
  /** Seconds (or days) per unit shown. */
  unit: number;
  unitLabel: MessageKey;
  min: number;
  max: number;
}

export const SECURITY_LIMITS: readonly Limit[] = [
  { key: 'revocationLagSecs', unit: 60, unitLabel: 'security.unit.minutes', min: 60, max: 86_400 },
  {
    key: 'agentSilenceSecs',
    unit: 60,
    unitLabel: 'security.unit.minutes',
    min: 60,
    max: 7 * 86_400,
  },
  {
    key: 'pendingChangeTtlSecs',
    unit: 3600,
    unitLabel: 'security.unit.hours',
    min: 3600,
    max: 30 * 86_400,
  },
  {
    key: 'accessRequestTtlSecs',
    unit: 60,
    unitLabel: 'security.unit.minutes',
    min: 300,
    max: 7 * 86_400,
  },
  { key: 'breakGlassTtlDays', unit: 1, unitLabel: 'security.unit.days', min: 1, max: 90 },
];

export function webhookUrlValid(raw: string): boolean {
  try {
    const u = new URL(raw);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    return (
      u.hostname !== '' &&
      !u.username &&
      !u.password &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && loopback))
    );
  } catch {
    return false;
  }
}

export function SecurityScreen() {
  const api = useApi();
  const readOnly = useMe().member.role !== 'owner';
  const query = useQuery(() => api.getSecuritySettings(), 'security');
  const diagnostics = useQuery(() => api.diagnostics(), 'diagnostics');
  const pending = usePendingChanges(['settings.security']);
  const { refresh: refreshCounts } = useCounts();
  return (
    <Page title={t('nav.security')} subtitle={t('security.subtitle')}>
      <PendingChangesNotice changes={pending.data} />
      <QueryView query={query}>
        {(settings) => (
          <SecurityForm
            key={JSON.stringify(settings)}
            initial={settings}
            readOnly={readOnly}
            onDone={() => {
              query.reload();
              pending.reload();
              diagnostics.reload();
              refreshCounts();
            }}
          />
        )}
      </QueryView>
      <Section title={t('diagnostics.title')} description={t('diagnostics.description')}>
        <QueryView query={diagnostics} skeletonRows={4}>
          {(d) => <DiagnosticsList diagnostics={d} />}
        </QueryView>
      </Section>
    </Page>
  );
}

function Card({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div>
        <h2 className="text-heading">{title}</h2>
        {description && <p className="text-caption text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function SecurityForm({
  initial,
  readOnly,
  onDone,
}: {
  initial: SecuritySettings;
  readOnly: boolean;
  onDone: () => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [fourEyes, setFourEyes] = useState(initial.fourEyes);
  const [texts, setTexts] = useState<Record<Limit['key'], string>>(() => {
    const out = {} as Record<Limit['key'], string>;
    for (const l of SECURITY_LIMITS) out[l.key] = String(initial[l.key] / l.unit);
    return out;
  });
  const [webhookOn, setWebhookOn] = useState(initial.notifyWebhook !== null);
  const [url, setUrl] = useState(initial.notifyWebhook?.url ?? '');
  const [token, setToken] = useState('');
  const [tried, setTried] = useState(false);

  const values = Object.fromEntries(
    SECURITY_LIMITS.map((l) => [l.key, Math.round(Number(texts[l.key]) * l.unit)]),
  ) as Record<Limit['key'], number>;
  const limitError = (l: Limit) => {
    const v = values[l.key];
    return Number.isFinite(v) && v >= l.min && v <= l.max
      ? undefined
      : t('security.range', {
          min: l.min / l.unit,
          max: l.max / l.unit,
          unit: t(l.unitLabel),
        });
  };
  const urlChanged = url.trim() !== (initial.notifyWebhook?.url ?? '');
  const errors = {
    url: !webhookOn || webhookUrlValid(url.trim()) ? undefined : t('security.webhook.urlInvalid'),
  };
  const valid = SECURITY_LIMITS.every((l) => !limitError(l)) && !errors.url;
  const switchingOff = initial.fourEyes && !fourEyes;

  const submit = () => {
    if (readOnly) return;
    setTried(true);
    if (!valid) return;
    const body: SecuritySettings = {
      fourEyes,
      ...values,
      notifyWebhook: webhookOn ? { url: url.trim(), token } : null,
    };
    // With four-eyes on, the save itself is only a proposal (`202`).
    void action
      .gated(() => api.saveSecuritySettings(body), t('security.saved'))
      .then((result) => {
        if (result !== 'failed') onDone();
      });
  };

  const show = (e: string | undefined) => (tried ? e : undefined);

  return (
    <form
      className="flex max-w-3xl flex-col gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {readOnly && (
        <p
          role="note"
          className="rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-caption"
        >
          {t('security.ownerOnly')}
        </p>
      )}
      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-4">
        <Card title={t('security.fourEyes.title')} description={t('security.fourEyes.description')}>
          <ToggleRow
            htmlFor="security-four-eyes"
            label={t('security.fourEyes.label')}
            description={t('security.fourEyes.hint')}
            control={
              <ToggleSwitch
                id="security-four-eyes"
                checked={fourEyes}
                disabled={readOnly}
                onChange={setFourEyes}
              />
            }
          />
          <ul className="list-disc pl-5 text-caption text-muted-foreground">
            <li>{t('security.fourEyes.covers.policies')}</li>
            <li>{t('security.fourEyes.covers.servers')}</li>
            <li>{t('security.fourEyes.covers.roles')}</li>
            <li>{t('security.fourEyes.covers.resets')}</li>
            <li>{t('security.fourEyes.covers.settings')}</li>
          </ul>
          {initial.fourEyes && (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption">
              {switchingOff ? t('security.fourEyes.offPending') : t('security.fourEyes.onPending')}
            </p>
          )}
        </Card>

        <Card
          title={t('security.thresholds.title')}
          description={t('security.thresholds.description')}
        >
          <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3">
            {SECURITY_LIMITS.map((l) => (
              <Field
                key={l.key}
                label={t(`security.field.${l.key}` as MessageKey, { unit: t(l.unitLabel) })}
                hint={t(`security.field.${l.key}.hint` as MessageKey)}
                error={show(limitError(l))}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    value={texts[l.key]}
                    inputMode="decimal"
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    className="w-32"
                    onChange={(e) =>
                      setTexts((x) => ({ ...x, [l.key]: e.target.value.replace(/[^\d.]/g, '') }))
                    }
                  />
                )}
              </Field>
            ))}
          </div>
        </Card>

        <Card title={t('security.webhook.title')} description={t('security.webhook.description')}>
          <ToggleRow
            htmlFor="security-webhook"
            label={t('security.webhook.enabled')}
            control={
              <ToggleSwitch
                id="security-webhook"
                checked={webhookOn}
                disabled={readOnly}
                onChange={setWebhookOn}
              />
            }
          />
          {webhookOn && (
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('security.webhook.url')} error={show(errors.url)}>
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    value={url}
                    placeholder="https://hooks.example.com/…"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                )}
              </Field>
              <Field
                label={t('security.webhook.token')}
                hint={
                  initial.notifyWebhook && !urlChanged
                    ? t('security.webhook.tokenKeep')
                    : t('security.webhook.tokenNew')
                }
              >
                {({ id, describedBy }) => (
                  <Input
                    id={id}
                    type="password"
                    value={token}
                    autoComplete="off"
                    aria-describedby={describedBy}
                    onChange={(e) => setToken(e.target.value)}
                  />
                )}
              </Field>
            </div>
          )}
          <p className="text-caption text-muted-foreground">{t('security.webhook.noEmail')}</p>
        </Card>
      </fieldset>
      {action.error && (
        <p role="alert" className="text-body text-destructive">
          {action.error}
        </p>
      )}
      {!readOnly && (
        <div className="flex justify-end">
          <Button type="submit" loading={action.busy}>
            {initial.fourEyes ? t('security.propose') : t('common.save')}
          </Button>
        </div>
      )}
    </form>
  );
}

type Check = { ok: boolean | 'info'; label: string; detail?: string };

/** `ServerDiagnostics` as a checklist: what is fine, what needs a look. */
export function diagnosticChecks(d: ServerDiagnostics): Check[] {
  const checks: Check[] = [
    {
      ok: d.publicUrlHttps,
      label: d.publicUrlHttps ? t('diagnostics.https.ok') : t('diagnostics.https.bad'),
    },
    {
      ok: !d.insecureHttpOverride,
      label: d.insecureHttpOverride ? t('diagnostics.override.on') : t('diagnostics.override.off'),
    },
    {
      ok: d.proxyWarnings.length === 0,
      label:
        d.proxyWarnings.length === 0
          ? t('diagnostics.proxy.ok', { n: d.trustedProxyHops })
          : t('diagnostics.proxy.bad', { n: d.trustedProxyHops }),
      detail: d.proxyWarnings.join('\n'),
    },
    {
      ok: d.laggingServers === 0,
      label:
        d.laggingServers === 0
          ? t('diagnostics.lagging.ok')
          : t('diagnostics.lagging.bad', { n: d.laggingServers }),
    },
    {
      ok: 'info',
      label: d.fourEyes ? t('diagnostics.fourEyes.on') : t('diagnostics.fourEyes.off'),
    },
    {
      ok: 'info',
      label: d.localLoginEnabled ? t('diagnostics.local.on') : t('diagnostics.local.off'),
    },
    { ok: 'info', label: d.scimEnabled ? t('diagnostics.scim.on') : t('diagnostics.scim.off') },
    {
      ok: 'info',
      label: t('diagnostics.queues', {
        notifications: d.unreadNotifications,
        changes: d.pendingChanges,
        requests: d.pendingAccessRequests,
      }),
    },
  ];
  return checks;
}

function DiagnosticsList({ diagnostics: d }: { diagnostics: ServerDiagnostics }) {
  const checks = diagnosticChecks(d);
  return (
    <div className="flex max-w-3xl flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <p className="text-caption text-muted-foreground">
        {t('diagnostics.version', { version: d.serverVersion, schema: d.schemaVersion })}
      </p>
      <ul className="flex flex-col gap-2" aria-label={t('diagnostics.title')}>
        {checks.map((c) => (
          <li key={c.label} className="flex items-start gap-2">
            {c.ok === 'info' ? (
              <Info className="mt-0.5 size-(--icon-lg) shrink-0 text-info" aria-hidden />
            ) : c.ok ? (
              <CheckCircle2 className="mt-0.5 size-(--icon-lg) shrink-0 text-success" aria-hidden />
            ) : (
              <AlertTriangle
                className="mt-0.5 size-(--icon-lg) shrink-0 text-warning"
                aria-hidden
              />
            )}
            <div className="min-w-0">
              <p className={cn('text-body', c.ok === false && 'font-medium')}>
                <span className="sr-only">
                  {c.ok === 'info'
                    ? t('diagnostics.state.info')
                    : c.ok
                      ? t('diagnostics.state.ok')
                      : t('diagnostics.state.warning')}
                  :{' '}
                </span>
                {c.label}
              </p>
              {c.detail && (
                <p className="text-caption break-words whitespace-pre-line text-muted-foreground">
                  {c.detail}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
