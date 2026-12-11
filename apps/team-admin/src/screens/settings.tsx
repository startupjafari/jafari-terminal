import { useId, useState, type ReactNode } from 'react';
import { Building2, DatabaseZap, KeyRound, Lock, MonitorSmartphone } from 'lucide-react';
import type { OidcSettings, SiemSettings, SpaceSettings } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe, useSession } from '../app/session';
import { Field, ToggleRow } from '../components/field';
import { FormGrid } from '../components/layout';
import { Page, PageActions, QueryView } from '../components/page';
import { t } from '../i18n';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { SectionPanel } from '../ui/section-panel';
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

/** The controls of one panel: disabled as a whole for a reader, 16 px apart. */
function PanelFields({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
      {children}
    </fieldset>
  );
}

/** The body of an integration that is switched off: centred in the panel, not a void. */
function PanelOff({ icon, title, hint }: { icon: ReactNode; title: string; hint: string }) {
  return <EmptyState icon={icon} title={title} description={hint} className="min-h-40 p-6" />;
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
          <AlertDescription>{t('settings.ownerOnly')}</AlertDescription>
        </Alert>
      )}
      {/* Two columns that end on one line: the space, its devices and the SIEM export
          on the left, sign-in through SSO (the longest form) on the right. */}
      <div className="grid min-w-0 flex-[1_0_auto] gap-(--panel-gap) lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-(--panel-gap) *:h-auto *:shrink-0 [&>*:last-child]:flex-1">
          <SectionPanel
            icon={<Building2 />}
            title={t('settings.space.title')}
            subtitle={t('settings.space.description')}
          >
            <PanelFields disabled={readOnly}>
              <FormGrid>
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
                      className="tabular-nums"
                      onChange={(e) => setTtlHours(e.target.value.replace(/[^\d.]/g, ''))}
                    />
                  )}
                </Field>
              </FormGrid>
            </PanelFields>
          </SectionPanel>
          <SectionPanel
            icon={<MonitorSmartphone />}
            title={t('settings.devices.title')}
            subtitle={t('settings.devices.description')}
            flush
          >
            <fieldset
              disabled={readOnly}
              className="m-0 flex min-w-0 flex-col divide-y divide-border border-0 px-4 py-1.5"
            >
              <ToggleRow
                htmlFor="set-device-approval"
                label={t('settings.deviceApproval')}
                description={t('settings.deviceApproval.hint')}
                control={
                  <ToggleSwitch
                    id="set-device-approval"
                    checked={draft.requireDeviceApproval}
                    disabled={readOnly}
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
                    disabled={readOnly}
                    onChange={(personalServersAllowed) => set({ personalServersAllowed })}
                  />
                }
              />
            </fieldset>
          </SectionPanel>
          <SectionPanel
            icon={<DatabaseZap />}
            title={t('settings.siem.title')}
            subtitle={t('settings.siem.description')}
            actions={
              <ToggleSwitch
                id="set-siem"
                label={t('settings.siem.enable')}
                checked={siem !== null}
                disabled={readOnly}
                onChange={(on) => set({ siem: on ? (initial.siem ?? DEFAULT_SIEM) : null })}
              />
            }
          >
            {siem ? (
              <PanelFields disabled={readOnly}>
                <FormGrid>
                  <Field label={t('settings.siem.kind')}>
                    {({ id }) => (
                      <Select value={siem.kind} onValueChange={(kind) => setSiem({ kind })}>
                        <SelectTrigger id={id} className="w-full">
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
                  {siem.kind === 'webhook' && (
                    <Field
                      className="col-span-full"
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
                </FormGrid>
                <div className="border-t border-border">
                  <ToggleRow
                    htmlFor="set-siem-tls"
                    label={t('settings.siem.tls')}
                    description={siem.tls ? undefined : t('settings.siem.tlsOffWarning')}
                    control={
                      <ToggleSwitch
                        id="set-siem-tls"
                        checked={siem.tls}
                        disabled={readOnly}
                        onChange={(tls) => setSiem({ tls })}
                      />
                    }
                  />
                </div>
              </PanelFields>
            ) : (
              <PanelOff
                icon={<DatabaseZap />}
                title={t('settings.siem.off')}
                hint={t('settings.siem.offHint')}
              />
            )}
          </SectionPanel>
        </div>
        <div className="flex min-w-0 flex-col gap-(--panel-gap) *:h-auto *:shrink-0 [&>*:last-child]:flex-1">
          <SectionPanel
            icon={<KeyRound />}
            title={t('settings.oidc.title')}
            subtitle={t('settings.oidc.description')}
            actions={
              <ToggleSwitch
                id="set-oidc"
                label={t('settings.oidc.enable')}
                checked={oidc !== null}
                disabled={readOnly}
                onChange={(on) => set({ oidc: on ? (initial.oidc ?? DEFAULT_OIDC) : null })}
              />
            }
          >
            {oidc ? (
              <PanelFields disabled={readOnly}>
                <FormGrid>
                  <Field
                    className="col-span-full"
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
                  <Field
                    className="col-span-full"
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
                        className="font-mono"
                        onChange={(e) => setOidc({ groupsClaim: e.target.value })}
                      />
                    )}
                  </Field>
                </FormGrid>
                <div className="border-t border-border">
                  <ToggleRow
                    htmlFor="set-oidc-auto"
                    label={t('settings.oidc.autoProvision')}
                    description={t('settings.oidc.autoProvisionHint')}
                    control={
                      <ToggleSwitch
                        id="set-oidc-auto"
                        checked={oidc.autoProvision}
                        disabled={readOnly}
                        onChange={(autoProvision) => setOidc({ autoProvision })}
                      />
                    }
                  />
                </div>
              </PanelFields>
            ) : (
              <PanelOff
                icon={<KeyRound />}
                title={t('settings.oidc.off')}
                hint={t('settings.oidc.offHint')}
              />
            )}
          </SectionPanel>
        </div>
      </div>

      {action.error && (
        <Alert variant="destructive">
          <AlertDescription>{action.error}</AlertDescription>
        </Alert>
      )}
      {!readOnly && (
        <PageActions>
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
          <Button type="submit" form={formId} loading={action.busy}>
            {t('common.save')}
          </Button>
        </PageActions>
      )}
    </form>
  );
}
