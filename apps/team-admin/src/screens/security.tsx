import { useId, useState, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Info,
  Lock,
  Timer,
  UsersRound,
  Webhook,
} from 'lucide-react';
import type { SecuritySettings, ServerDiagnostics } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useCounts } from '../app/counts';
import { useMe } from '../app/session';
import { Field, ToggleRow } from '../components/field';
import { FormGrid, PanelGrid } from '../components/layout';
import { Page, PageActions, QueryView } from '../components/page';
import { PendingChangesNotice, usePendingChanges } from '../components/pending';
import { t, type MessageKey } from '../i18n';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { SectionPanel } from '../ui/section-panel';
import { ListSkeleton } from '../ui/skeletons';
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
            diagnostics={
              <SectionPanel
                icon={<Activity />}
                title={t('diagnostics.title')}
                subtitle={
                  diagnostics.data
                    ? t('diagnostics.version', {
                        version: diagnostics.data.serverVersion,
                        schema: diagnostics.data.schemaVersion,
                      })
                    : t('diagnostics.description')
                }
              >
                <QueryView
                  query={diagnostics}
                  fill={false}
                  skeleton={<ListSkeleton rows={8} className="p-0" />}
                >
                  {(d) => <DiagnosticsList diagnostics={d} />}
                </QueryView>
              </SectionPanel>
            }
            onDone={() => {
              query.reload();
              pending.reload();
              diagnostics.reload();
              refreshCounts();
            }}
          />
        )}
      </QueryView>
    </Page>
  );
}

/** The controls of one panel: disabled as a whole for a reader, 16 px apart. */
function PanelFields({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
      {children}
    </fieldset>
  );
}

export function SecurityForm({
  initial,
  readOnly,
  diagnostics,
  onDone,
}: {
  initial: SecuritySettings;
  readOnly: boolean;
  /** The diagnostics panel: the fourth card of the grid, beside the webhook. */
  diagnostics?: ReactNode;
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
  const formId = useId();

  return (
    <form
      id={formId}
      className="flex min-w-0 flex-[1_0_auto] flex-col gap-(--page-gap)"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {readOnly && (
        <Alert role="note" variant="info">
          <Lock aria-hidden />
          <AlertDescription>{t('security.ownerOnly')}</AlertDescription>
        </Alert>
      )}
      <PanelGrid columns={2} minWidth={400} fill>
        <SectionPanel
          icon={<UsersRound />}
          title={t('security.fourEyes.title')}
          subtitle={t('security.fourEyes.description')}
        >
          <PanelFields disabled={readOnly}>
            <div className="-my-2.5">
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
            </div>
            <ul className="flex list-disc flex-col gap-1 border-t border-border pt-4 pl-5 text-sm text-pretty text-muted-foreground">
              <li>{t('security.fourEyes.covers.policies')}</li>
              <li>{t('security.fourEyes.covers.servers')}</li>
              <li>{t('security.fourEyes.covers.roles')}</li>
              <li>{t('security.fourEyes.covers.resets')}</li>
              <li>{t('security.fourEyes.covers.settings')}</li>
            </ul>
            {initial.fourEyes && (
              <Alert role="note" variant="warning">
                <AlertTriangle aria-hidden />
                <AlertDescription>
                  {switchingOff
                    ? t('security.fourEyes.offPending')
                    : t('security.fourEyes.onPending')}
                </AlertDescription>
              </Alert>
            )}
          </PanelFields>
        </SectionPanel>

        <SectionPanel
          icon={<Webhook />}
          title={t('security.webhook.title')}
          subtitle={t('security.webhook.description')}
          actions={
            <ToggleSwitch
              id="security-webhook"
              label={t('security.webhook.enabled')}
              checked={webhookOn}
              disabled={readOnly}
              onChange={setWebhookOn}
            />
          }
        >
          {webhookOn ? (
            <PanelFields disabled={readOnly}>
              <FormGrid columns={1}>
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
              </FormGrid>
              <p className="border-t border-border pt-4 text-xs leading-4 text-pretty text-muted-foreground">
                {t('security.webhook.noEmail')}
              </p>
            </PanelFields>
          ) : (
            <EmptyState
              icon={<Webhook />}
              title={t('security.webhook.off')}
              description={t('security.webhook.noEmail')}
              className="min-h-40 p-6"
            />
          )}
        </SectionPanel>

        <SectionPanel
          icon={<Timer />}
          title={t('security.thresholds.title')}
          subtitle={t('security.thresholds.description')}
        >
          <PanelFields disabled={readOnly}>
            <FormGrid>
              {SECURITY_LIMITS.map((l, i) => (
                <Field
                  key={l.key}
                  // Five limits in two columns: the last one takes its row whole.
                  className={i === SECURITY_LIMITS.length - 1 ? 'col-span-full' : undefined}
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
                      className="tabular-nums"
                      onChange={(e) =>
                        setTexts((x) => ({ ...x, [l.key]: e.target.value.replace(/[^\d.]/g, '') }))
                      }
                    />
                  )}
                </Field>
              ))}
            </FormGrid>
          </PanelFields>
        </SectionPanel>

        {diagnostics}
      </PanelGrid>
      {action.error && (
        <Alert variant="destructive">
          <AlertDescription>{action.error}</AlertDescription>
        </Alert>
      )}
      {!readOnly && (
        <PageActions>
          <Button type="submit" form={formId} loading={action.busy}>
            {initial.fourEyes ? t('security.propose') : t('common.save')}
          </Button>
        </PageActions>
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
    <ul className="-my-2 flex flex-col divide-y divide-border" aria-label={t('diagnostics.title')}>
      {checks.map((c) => (
        <li key={c.label} className="flex min-h-10 items-start gap-3 py-2.5">
          {c.ok === 'info' ? (
            <Info className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />
          ) : c.ok ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
          ) : (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <p className={cn('text-sm leading-5 text-pretty', c.ok === false && 'font-medium')}>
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
              <p className="text-xs leading-4 break-words whitespace-pre-line text-muted-foreground">
                {c.detail}
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
