import { useState } from 'react';
import type { OidcSettings, SiemSettings, SpaceSettings } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe, useSession } from '../app/session';
import { Field, ToggleRow } from '../components/field';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ToggleSwitch } from '../ui/toggle-switch';

const DEFAULT_OIDC: OidcSettings = {
  issuer: '',
  clientId: '',
  clientSecret: '',
  groupsClaim: 'groups',
  autoProvision: false,
};
const DEFAULT_SIEM: SiemSettings = { kind: 'syslog', target: '', tls: true, token: '' };

const SESSION_TTL_MIN_SECS = 15 * 60;
const SESSION_TTL_MAX_SECS = 30 * 86400;

export function SettingsScreen() {
  const api = useApi();
  // Owner and admin read the settings; the server lets only the owner save them.
  const readOnly = useMe().member.role !== 'owner';
  const query = useQuery(() => api.getSettings(), 'settings');
  return (
    <Page title={t('nav.settings')} subtitle={t('settings.subtitle')}>
      <QueryView query={query}>
        {(settings) => (
          <SettingsForm
            key={JSON.stringify(settings)}
            initial={settings}
            readOnly={readOnly}
            onSaved={query.reload}
          />
        )}
      </QueryView>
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

export function SettingsForm({
  initial,
  readOnly = false,
  onSaved,
}: {
  initial: SpaceSettings;
  /** Shown to an admin: every control is disabled and nothing can be saved. */
  readOnly?: boolean;
  onSaved: () => void;
}) {
  const api = useApi();
  const { refresh } = useSession();
  const action = useAction({ inlineError: true });
  const [draft, setDraft] = useState<SpaceSettings>(initial);
  const [ttlHours, setTtlHours] = useState(String(initial.sessionTtlSecs / 3600));
  const [tried, setTried] = useState(false);

  const set = (patch: Partial<SpaceSettings>) => setDraft((d) => ({ ...d, ...patch }));
  const setOidc = (patch: Partial<OidcSettings>) =>
    setDraft((d) => ({ ...d, oidc: { ...(d.oidc ?? DEFAULT_OIDC), ...patch } }));
  const setSiem = (patch: Partial<SiemSettings>) =>
    setDraft((d) => ({ ...d, siem: { ...(d.siem ?? DEFAULT_SIEM), ...patch } }));

  const ttlSecs = Math.round(Number(ttlHours) * 3600);
  const oidc = draft.oidc;
  const siem = draft.siem;
  // A secret is required only when the integration is switched on for the first time.
  const oidcIsNew = initial.oidc === null;
  const errors = {
    spaceName: draft.spaceName.trim() ? undefined : t('common.required'),
    ttl:
      Number.isFinite(ttlSecs) && ttlSecs >= SESSION_TTL_MIN_SECS && ttlSecs <= SESSION_TTL_MAX_SECS
        ? undefined
        : t('settings.sessionTtl.invalid'),
    issuer:
      !oidc || /^https:\/\/.+/.test(oidc.issuer.trim())
        ? undefined
        : t('settings.oidc.issuerInvalid'),
    clientId: !oidc || oidc.clientId.trim() ? undefined : t('common.required'),
    clientSecret: !oidc || !oidcIsNew || oidc.clientSecret ? undefined : t('common.required'),
    groupsClaim: !oidc || oidc.groupsClaim.trim() ? undefined : t('common.required'),
    siemTarget: !siem
      ? undefined
      : siem.kind === 'webhook'
        ? /^https?:\/\/.+/.test(siem.target.trim())
          ? undefined
          : t('settings.siem.urlInvalid')
        : /^[^\s:]+:\d{1,5}$/.test(siem.target.trim())
          ? undefined
          : t('settings.siem.hostPortInvalid'),
  };
  const valid = Object.values(errors).every((e) => e === undefined);
  const show = (e: string | undefined) => (tried ? e : undefined);

  const submit = () => {
    if (readOnly) return;
    setTried(true);
    if (!valid) return;
    const body: SpaceSettings = {
      ...draft,
      spaceName: draft.spaceName.trim(),
      sessionTtlSecs: ttlSecs,
      oidc: oidc
        ? {
            ...oidc,
            issuer: oidc.issuer.trim(),
            clientId: oidc.clientId.trim(),
            groupsClaim: oidc.groupsClaim.trim(),
          }
        : null,
      siem: siem ? { ...siem, target: siem.target.trim() } : null,
    };
    void action
      .run(() => api.saveSettings(body), t('settings.saved'))
      .then((ok) => {
        if (ok) {
          onSaved();
          // The space name in the shell comes from `/meta`.
          void refresh();
        }
      });
  };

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
          className="rounded-lg border border-border bg-muted px-3 py-2 text-body text-muted-foreground"
        >
          {t('settings.ownerOnly')}
        </p>
      )}
      <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        <Card title={t('settings.space.title')}>
          <Field label={t('settings.spaceName')} error={show(errors.spaceName)}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={draft.spaceName}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                onChange={(e) => set({ spaceName: e.target.value })}
              />
            )}
          </Field>
          <ToggleRow
            htmlFor="set-device-approval"
            label={t('settings.deviceApproval')}
            description={t('settings.deviceApproval.hint')}
            control={
              <ToggleSwitch
                id="set-device-approval"
                checked={draft.requireDeviceApproval}
                onChange={(requireDeviceApproval) => set({ requireDeviceApproval })}
              />
            }
          />
          <ToggleRow
            htmlFor="set-personal"
            label={t('settings.personalServers')}
            description={t('settings.personalServers.hint')}
            control={
              <ToggleSwitch
                id="set-personal"
                checked={draft.personalServersAllowed}
                onChange={(personalServersAllowed) => set({ personalServersAllowed })}
              />
            }
          />
          <Field
            label={t('settings.sessionTtl')}
            hint={t('settings.sessionTtl.hint')}
            error={show(errors.ttl)}
          >
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={ttlHours}
                inputMode="decimal"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                className="w-32"
                onChange={(e) => setTtlHours(e.target.value.replace(/[^\d.]/g, ''))}
              />
            )}
          </Field>
        </Card>

        <Card title={t('settings.oidc.title')} description={t('settings.oidc.description')}>
          <ToggleRow
            htmlFor="set-oidc"
            label={t('settings.oidc.enable')}
            control={
              <ToggleSwitch
                id="set-oidc"
                checked={oidc !== null}
                onChange={(on) => set({ oidc: on ? (initial.oidc ?? DEFAULT_OIDC) : null })}
              />
            }
          />
          {oidc && (
            <>
              <Field
                label={t('settings.oidc.issuer')}
                hint={t('settings.oidc.issuerHint')}
                error={show(errors.issuer)}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    type="url"
                    value={oidc.issuer}
                    placeholder="https://login.example.com/realms/acme"
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    onChange={(e) => setOidc({ issuer: e.target.value })}
                  />
                )}
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label={t('settings.oidc.clientId')} error={show(errors.clientId)}>
                  {({ id, describedBy, invalid }) => (
                    <Input
                      id={id}
                      value={oidc.clientId}
                      autoComplete="off"
                      aria-describedby={describedBy}
                      aria-invalid={invalid || undefined}
                      onChange={(e) => setOidc({ clientId: e.target.value })}
                    />
                  )}
                </Field>
                <Field
                  label={t('settings.oidc.clientSecret')}
                  hint={oidcIsNew ? t('settings.secret.writeOnly') : t('settings.secret.keep')}
                  error={show(errors.clientSecret)}
                >
                  {({ id, describedBy, invalid }) => (
                    <Input
                      id={id}
                      type="password"
                      value={oidc.clientSecret}
                      autoComplete="new-password"
                      placeholder={oidcIsNew ? '' : '••••••••'}
                      aria-describedby={describedBy}
                      aria-invalid={invalid || undefined}
                      onChange={(e) => setOidc({ clientSecret: e.target.value })}
                    />
                  )}
                </Field>
              </div>
              <Field
                label={t('settings.oidc.groupsClaim')}
                hint={t('settings.oidc.groupsClaimHint')}
                error={show(errors.groupsClaim)}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    value={oidc.groupsClaim}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    className="w-64 font-mono"
                    onChange={(e) => setOidc({ groupsClaim: e.target.value })}
                  />
                )}
              </Field>
              <ToggleRow
                htmlFor="set-oidc-auto"
                label={t('settings.oidc.autoProvision')}
                description={t('settings.oidc.autoProvisionHint')}
                control={
                  <ToggleSwitch
                    id="set-oidc-auto"
                    checked={oidc.autoProvision}
                    onChange={(autoProvision) => setOidc({ autoProvision })}
                  />
                }
              />
            </>
          )}
        </Card>

        <Card title={t('settings.siem.title')} description={t('settings.siem.description')}>
          <ToggleRow
            htmlFor="set-siem"
            label={t('settings.siem.enable')}
            control={
              <ToggleSwitch
                id="set-siem"
                checked={siem !== null}
                onChange={(on) => set({ siem: on ? (initial.siem ?? DEFAULT_SIEM) : null })}
              />
            }
          />
          {siem && (
            <>
              <div className="grid grid-cols-[12rem_minmax(0,1fr)] gap-3">
                <Field label={t('settings.siem.kind')}>
                  {({ id }) => (
                    <Select value={siem.kind} onValueChange={(kind) => setSiem({ kind })}>
                      <SelectTrigger id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="syslog">{t('settings.siem.syslog')}</SelectItem>
                        <SelectItem value="webhook">{t('settings.siem.webhook')}</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </Field>
                <Field
                  label={
                    siem.kind === 'webhook' ? t('settings.siem.url') : t('settings.siem.hostPort')
                  }
                  error={show(errors.siemTarget)}
                >
                  {({ id, describedBy, invalid }) => (
                    <Input
                      id={id}
                      value={siem.target}
                      placeholder={
                        siem.kind === 'webhook'
                          ? 'https://siem.example.com/ingest'
                          : 'siem.example.com:6514'
                      }
                      autoComplete="off"
                      spellCheck={false}
                      aria-describedby={describedBy}
                      aria-invalid={invalid || undefined}
                      className="font-mono"
                      onChange={(e) => setSiem({ target: e.target.value })}
                    />
                  )}
                </Field>
              </div>
              <ToggleRow
                htmlFor="set-siem-tls"
                label={t('settings.siem.tls')}
                description={siem.tls ? undefined : t('settings.siem.tlsOffWarning')}
                control={
                  <ToggleSwitch
                    id="set-siem-tls"
                    checked={siem.tls}
                    onChange={(tls) => setSiem({ tls })}
                  />
                }
              />
              {siem.kind === 'webhook' && (
                <Field
                  label={t('settings.siem.token')}
                  hint={
                    initial.siem === null
                      ? t('settings.secret.writeOnly')
                      : t('settings.secret.keep')
                  }
                >
                  {({ id, describedBy }) => (
                    <Input
                      id={id}
                      type="password"
                      value={siem.token}
                      autoComplete="new-password"
                      placeholder={initial.siem === null ? '' : '••••••••'}
                      aria-describedby={describedBy}
                      onChange={(e) => setSiem({ token: e.target.value })}
                    />
                  )}
                </Field>
              )}
            </>
          )}
        </Card>
      </fieldset>

      {action.error && (
        <p role="alert" className="text-body text-destructive">
          {action.error}
        </p>
      )}
      {!readOnly && (
        <div className="flex items-center gap-2">
          <Button type="submit" loading={action.busy}>
            {t('common.save')}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={action.busy}
            onClick={() => {
              setDraft(initial);
              setTtlHours(String(initial.sessionTtlSecs / 3600));
              setTried(false);
            }}
          >
            {t('settings.revert')}
          </Button>
        </div>
      )}
    </form>
  );
}
