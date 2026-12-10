import { useEffect, useMemo, useState } from 'react';
import { Network, Pencil, Plus, RefreshCw, Trash2, Unplug } from 'lucide-react';
import type {
  EnrollmentToken,
  Gateway,
  GatewayInput,
  GatewaySettings,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { canManage } from '../app/nav';
import { Link, useLocation } from '../app/router';
import { useMe } from '../app/session';
import { ChipsInput } from '../components/chips-input';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field, ToggleRow } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { GatewayHealthBadge, useTicker } from '../components/gateway-bits';
import { Page, QueryView, Section } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { formatAgo, formatDuration, formatTime } from '../lib/format';
import {
  formatBytes,
  gatewaySettingsErrors,
  GATEWAY_LIMITS,
  isGatewayAddress,
  isIpOrCidr,
  MIB,
} from '../lib/gateway';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { ToggleSwitch } from '../ui/toggle-switch';

const POLL_MS = 15_000;

/**
 * Gateways (API.md §7.2): who reads — owner, admin, auditor; who changes —
 * owner and admin; the recording and session limits of the space below the
 * list, changed by the owner only.
 */
export function GatewaysScreen() {
  const api = useApi();
  const me = useMe();
  const manage = canManage(me.member.role);
  const query = useQuery(() => api.listGateways(), 'gateways', POLL_MS);
  const now = useTicker(5000);
  const [focusId, setFocusId] = useState(useLocation().search.get('id') ?? '');
  const [editing, setEditing] = useState<Gateway | 'new'>();
  const [enrolling, setEnrolling] = useState<Gateway>();
  const [deleting, setDeleting] = useState<Gateway>();
  const action = useAction();

  const rows = useMemo(
    () => (query.data ?? []).filter((g) => !focusId || g.id === focusId),
    [query.data, focusId],
  );

  const columns: Column<Gateway>[] = [
    {
      id: 'name',
      header: t('gateways.col.name'),
      cell: (g) => (
        <div className="min-w-0">
          <p className="font-medium">{g.name}</p>
          <p className="font-mono text-caption text-muted-foreground">{g.address}</p>
        </div>
      ),
    },
    {
      id: 'egress',
      header: t('gateways.col.egress'),
      cell: (g) => (
        <ul className="flex flex-col font-mono text-mono">
          {g.egressAddresses.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      ),
    },
    {
      id: 'state',
      header: t('gateways.col.state'),
      cell: (g) => (
        <div className="flex flex-col items-start gap-0.5">
          <GatewayHealthBadge gateway={g} now={now} />
          <span className="text-caption text-muted-foreground">
            {g.enrolled ? t('gateways.enrolled') : t('gateways.notEnrolled')}
            {' · '}
            {g.hostCertificate ? t('gateways.hostCert.yes') : t('gateways.hostCert.no')}
          </span>
        </div>
      ),
    },
    {
      id: 'seen',
      header: t('gateways.col.lastSeen'),
      cell: (g) => (
        <time title={formatTime(g.lastSeenAt)} className="whitespace-nowrap">
          {formatAgo(g.lastSeenAt, now)}
        </time>
      ),
    },
    {
      id: 'version',
      header: t('gateways.col.version'),
      cell: (g) =>
        g.version ? (
          <span className="font-mono text-mono">{g.version}</span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    {
      id: 'live',
      header: t('gateways.col.live'),
      cell: (g) =>
        g.liveSessions > 0 ? (
          <Link
            to={`/sessions?status=live&gatewayId=${encodeURIComponent(g.id)}`}
            className="font-medium text-success underline-offset-4 hover:underline"
          >
            {t('gateways.liveSessions', { n: g.liveSessions })}
          </Link>
        ) : (
          <span className="text-muted-foreground">0</span>
        ),
    },
  ];
  if (manage) {
    columns.push({
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (g) => (
        <>
          <Button variant="outline" onClick={() => setEnrolling(g)}>
            <Unplug aria-hidden />
            {g.enrolled ? t('gateways.reenroll') : t('gateways.enroll')}
          </Button>
          <IconButton
            label={t('gateways.edit', { name: g.name })}
            icon={<Pencil />}
            onClick={() => setEditing(g)}
          />
          <IconButton
            label={t('gateways.delete.action', { name: g.name })}
            icon={<Trash2 />}
            variant="danger"
            onClick={() => setDeleting(g)}
          />
        </>
      ),
    });
  }

  return (
    <Page
      title={t('nav.gateways')}
      subtitle={t('gateways.subtitle')}
      actions={
        <>
          <IconButton
            label={t('common.refresh')}
            icon={<RefreshCw />}
            busy={query.refreshing}
            onClick={query.reload}
          />
          {manage && (
            <Button onClick={() => setEditing('new')}>
              <Plus aria-hidden />
              {t('gateways.add')}
            </Button>
          )}
        </>
      }
    >
      <p className="max-w-3xl text-caption text-muted-foreground">{t('gateways.how')}</p>
      {focusId && (
        <p role="status" className="flex flex-wrap items-center gap-2 text-caption">
          {t('gateways.focused')}
          <Button variant="link" className="h-auto p-0" onClick={() => setFocusId('')}>
            {t('servers.focused.showAll')}
          </Button>
        </p>
      )}
      <QueryView
        query={query}
        isEmpty={() => rows.length === 0}
        empty={
          focusId ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => setFocusId('')}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
              icon={<Network />}
              title={t('gateways.empty.title')}
              description={t('gateways.empty.description')}
              action={
                manage ? (
                  <Button onClick={() => setEditing('new')}>{t('gateways.add')}</Button>
                ) : undefined
              }
            />
          )
        }
      >
        {() => (
          <DataTable
            caption={t('nav.gateways')}
            columns={columns}
            rows={rows}
            rowKey={(g) => g.id}
          />
        )}
      </QueryView>

      <GatewaySettingsSection />

      {editing && (
        <GatewayDialog
          gateway={editing === 'new' ? undefined : editing}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) query.reload();
          }}
        />
      )}
      {enrolling && (
        <EnrollGatewayDialog
          gateway={enrolling}
          onClose={() => {
            setEnrolling(undefined);
            query.reload();
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        title={t('gateways.delete.title', { name: deleting?.name ?? '' })}
        confirmLabel={t('common.delete')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void action
            .run(() => api.deleteGateway(target.id), t('gateways.deleted', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setDeleting(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>{t('gateways.delete.effect')}</p>
        {deleting && deleting.liveSessions > 0 && (
          <p className="font-medium text-destructive">
            {t('gateways.delete.live', { n: deleting.liveSessions })}
          </p>
        )}
      </ConfirmDialog>
    </Page>
  );
}

function GatewayDialog({
  gateway,
  onClose,
}: {
  gateway: Gateway | undefined;
  onClose: (saved: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [name, setName] = useState(gateway?.name ?? '');
  const [address, setAddress] = useState(gateway?.address ?? '');
  const [egress, setEgress] = useState<string[]>(gateway?.egressAddresses ?? []);
  const [tried, setTried] = useState(false);

  const errors = {
    name: !name.trim()
      ? t('common.required')
      : [...name.trim()].length > 64
        ? t('gateways.form.nameLong')
        : undefined,
    address: isGatewayAddress(address) ? undefined : t('gateways.form.addressInvalid'),
    egress:
      egress.length === 0
        ? t('gateways.form.egressRequired')
        : egress.length > 32
          ? t('gateways.form.egressTooMany')
          : undefined,
  };
  const valid = !errors.name && !errors.address && !errors.egress;
  const hostChanged =
    gateway !== undefined &&
    gateway.hostCertificate &&
    address.trim().replace(/:\d+$/, '') !== gateway.address.replace(/:\d+$/, '');

  const submit = () => {
    setTried(true);
    if (!valid) return;
    const input: GatewayInput = {
      name: name.trim(),
      address: address.trim(),
      egressAddresses: egress,
    };
    const saved = t('gateways.saved', { name: input.name });
    void action
      .run(() => (gateway ? api.updateGateway(gateway.id, input) : api.createGateway(input)), saved)
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => !open && onClose(false)}
      title={gateway ? t('gateways.edit', { name: gateway.name }) : t('gateways.add')}
      submitLabel={gateway ? t('common.save') : t('gateways.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('gateways.form.name')} error={tried ? errors.name : undefined}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={name}
              autoFocus
              maxLength={64}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('gateways.form.address')}
          hint={t('gateways.form.addressHint')}
          error={tried ? errors.address : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={address}
              placeholder="gw.example.com:22"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setAddress(e.target.value)}
            />
          )}
        </Field>
      </div>
      {hostChanged && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption">
          {t('gateways.form.hostChanged')}
        </p>
      )}
      <Field
        label={t('gateways.form.egress')}
        hint={t('gateways.form.egressHint')}
        error={tried ? errors.egress : undefined}
      >
        {({ id, describedBy }) => (
          <ChipsInput
            id={id}
            describedBy={describedBy}
            values={egress}
            onChange={setEgress}
            placeholder="10.0.5.10"
            ariaLabel={t('gateways.form.egress')}
            validate={(v) => (isIpOrCidr(v) ? undefined : t('gateways.form.egressInvalid'))}
          />
        )}
      </Field>
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3 text-caption">
        <p className="text-label">{t('gateways.egress.title')}</p>
        <p>{t('gateways.egress.what')}</p>
        <p>{t('gateways.egress.sameNetwork')}</p>
        <p className="text-warning">{t('gateways.egress.nat')}</p>
        <p>{t('gateways.egress.several')}</p>
      </div>
    </FormDialog>
  );
}

/** One-time enrolment token: the install command is shown once, monospace, copied whole. */
function EnrollGatewayDialog({ gateway, onClose }: { gateway: Gateway; onClose: () => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [token, setToken] = useState<EnrollmentToken>();

  const generate = () => {
    void action.run(async () => {
      setToken(await api.enrollGateway(gateway.id));
    });
  };

  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={t('gateways.enrollDialog.title', { name: gateway.name })}
      description={t('gateways.enrollDialog.description')}
      submitLabel={t('servers.enroll.generate')}
      hideSubmit={token !== undefined}
      busy={action.busy}
      error={action.error}
      onSubmit={generate}
    >
      {token ? (
        <>
          <p
            role="status"
            className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body"
          >
            {t('servers.enroll.once', { time: formatTime(token.expiresAt) })}
          </p>
          <div className="flex flex-col gap-1">
            <p className="text-label">{t('servers.enroll.command')}</p>
            <CodeBlock
              value={token.installCommand}
              copyLabel={t('servers.enroll.copyCommand')}
              label={t('servers.enroll.command')}
              wrap={false}
            />
            <p className="text-caption text-muted-foreground">
              {t('gateways.enrollDialog.commandHint')}
            </p>
          </div>
        </>
      ) : (
        <ul className="list-disc pl-5 text-body text-muted-foreground">
          <li>{t('gateways.enrollDialog.step1')}</li>
          <li>{t('gateways.enrollDialog.step2')}</li>
          <li>{t('gateways.enrollDialog.step3')}</li>
          {gateway.enrolled && (
            <li className="text-warning">{t('gateways.enrollDialog.already')}</li>
          )}
        </ul>
      )}
    </FormDialog>
  );
}

// ───────────────────────── space settings ─────────────────────────

interface SettingsForm {
  recordInput: boolean;
  retentionDays: string;
  maxRecordingMib: string;
  maxSessionSecs: string;
  idleTimeoutSecs: string;
  unreachableGraceSecs: string;
}

function toForm(s: GatewaySettings): SettingsForm {
  return {
    recordInput: s.recordInput,
    retentionDays: String(s.retentionDays),
    maxRecordingMib: String(Math.round((s.maxRecordingBytes / MIB) * 100) / 100),
    maxSessionSecs: String(s.maxSessionSecs),
    idleTimeoutSecs: String(s.idleTimeoutSecs),
    unreachableGraceSecs: String(s.unreachableGraceSecs),
  };
}

/** The form back to `GatewaySettings`; an untouched size keeps the exact stored bytes. */
function fromForm(form: SettingsForm, stored: GatewaySettings): GatewaySettings {
  const mib = Number(form.maxRecordingMib);
  const untouched = form.maxRecordingMib === toForm(stored).maxRecordingMib;
  return {
    recordInput: form.recordInput,
    retentionDays: Number(form.retentionDays),
    maxRecordingBytes: untouched ? stored.maxRecordingBytes : Math.round(mib * MIB),
    maxSessionSecs: Number(form.maxSessionSecs),
    idleTimeoutSecs: Number(form.idleTimeoutSecs),
    unreachableGraceSecs: Number(form.unreachableGraceSecs),
  };
}

const NUMBER_FIELDS: {
  key: Exclude<keyof SettingsForm, 'recordInput'>;
  setting: keyof GatewaySettings;
  unit: MessageKey;
}[] = [
  { key: 'retentionDays', setting: 'retentionDays', unit: 'gwSettings.unit.days' },
  { key: 'maxRecordingMib', setting: 'maxRecordingBytes', unit: 'gwSettings.unit.mib' },
  { key: 'maxSessionSecs', setting: 'maxSessionSecs', unit: 'gwSettings.unit.secs' },
  { key: 'idleTimeoutSecs', setting: 'idleTimeoutSecs', unit: 'gwSettings.unit.secs' },
  { key: 'unreachableGraceSecs', setting: 'unreachableGraceSecs', unit: 'gwSettings.unit.secs' },
];

function hintFor(key: (typeof NUMBER_FIELDS)[number]['key'], value: string): string {
  const n = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(n);
  const L = GATEWAY_LIMITS;
  switch (key) {
    case 'retentionDays':
      return t('gwSettings.retentionDays.hint', {
        min: L.retentionDays.min,
        max: L.retentionDays.max,
      });
    case 'maxRecordingMib':
      return `${t('gwSettings.maxRecording.hint')}${valid ? ` (${formatBytes(Math.round(n * MIB))})` : ''}`;
    case 'maxSessionSecs':
      return `${t('gwSettings.maxSession.hint')}${valid && n > 0 ? ` — ${formatDuration(n)}` : ''}`;
    case 'idleTimeoutSecs':
      return `${t('gwSettings.idle.hint')}${valid && n > 0 ? ` — ${formatDuration(n)}` : valid && n === 0 ? ` — ${t('gwSettings.idle.never')}` : ''}`;
    case 'unreachableGraceSecs':
      return t('gwSettings.grace.hint');
  }
}

/** `recordInput`, retention and session limits: the owner edits, admin and auditor read. */
function GatewaySettingsSection() {
  const api = useApi();
  const me = useMe();
  const owner = me.member.role === 'owner';
  const query = useQuery(() => api.getGatewaySettings(), 'gateway-settings');
  const action = useAction({ inlineError: true, withReason: true });
  const [form, setForm] = useState<SettingsForm>();
  const [confirmInput, setConfirmInput] = useState(false);
  const [tried, setTried] = useState(false);

  const stored = query.data;
  useEffect(() => {
    // The form starts from what the server holds, and again after a save.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stored) setForm(toForm(stored));
  }, [stored]);

  const candidate = form && stored ? fromForm(form, stored) : undefined;
  const bad = candidate ? gatewaySettingsErrors(candidate) : [];
  const dirty =
    candidate !== undefined &&
    stored !== undefined &&
    JSON.stringify(candidate) !== JSON.stringify(stored);

  const save = () => {
    setTried(true);
    if (!candidate || bad.length) return;
    void action
      .run(() => api.saveGatewaySettings(candidate), t('gwSettings.saved'))
      .then((ok) => {
        if (ok) {
          setTried(false);
          query.reload();
        }
      });
  };

  return (
    <Section
      title={t('gwSettings.title')}
      description={owner ? t('gwSettings.description') : t('gwSettings.readOnly')}
    >
      <QueryView query={query} skeletonRows={3}>
        {() =>
          form ? (
            <form
              className="flex max-w-3xl flex-col gap-3 rounded-xl border border-border bg-card p-4"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
              noValidate
            >
              <div
                className={
                  form.recordInput
                    ? 'flex flex-col gap-2 rounded-lg border-2 border-destructive bg-destructive/10 p-3'
                    : 'flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3'
                }
              >
                <ToggleRow
                  htmlFor="gw-record-input"
                  label={t('gwSettings.recordInput.label')}
                  description={t('gwSettings.recordInput.description')}
                  control={
                    <ToggleSwitch
                      id="gw-record-input"
                      checked={form.recordInput}
                      disabled={!owner}
                      onChange={(on) =>
                        on ? setConfirmInput(true) : setForm({ ...form, recordInput: false })
                      }
                    />
                  }
                />
                <p role="note" className="text-caption font-medium text-destructive">
                  {t('gwSettings.recordInput.warning')}
                </p>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
                {NUMBER_FIELDS.map((f) => (
                  <Field
                    key={f.key}
                    label={`${t(`gwSettings.${f.key}` as MessageKey)}, ${t(f.unit)}`}
                    hint={hintFor(f.key, form[f.key])}
                    error={
                      tried && bad.includes(f.setting) ? t('gwSettings.outOfRange') : undefined
                    }
                  >
                    {({ id, describedBy, invalid }) => (
                      <Input
                        id={id}
                        value={form[f.key]}
                        inputMode="decimal"
                        disabled={!owner}
                        className="font-mono"
                        aria-describedby={describedBy}
                        aria-invalid={invalid || undefined}
                        onChange={(e) =>
                          setForm({ ...form, [f.key]: e.target.value.replace(/[^\d.]/g, '') })
                        }
                      />
                    )}
                  </Field>
                ))}
              </div>
              {action.error && (
                <p role="alert" className="text-body text-destructive">
                  {action.error}
                </p>
              )}
              {owner && (
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!dirty || action.busy}
                    onClick={() => stored && setForm(toForm(stored))}
                  >
                    {t('gwSettings.reset')}
                  </Button>
                  <Button type="submit" loading={action.busy} disabled={!dirty}>
                    {t('common.save')}
                  </Button>
                </div>
              )}
            </form>
          ) : null
        }
      </QueryView>
      <ConfirmDialog
        open={confirmInput}
        onOpenChange={setConfirmInput}
        title={t('gwSettings.recordInput.confirmTitle')}
        confirmLabel={t('gwSettings.recordInput.confirm')}
        destructive
        onConfirm={() => {
          if (form) setForm({ ...form, recordInput: true });
          setConfirmInput(false);
        }}
      >
        <p>{t('gwSettings.recordInput.warning')}</p>
        <p>{t('gwSettings.recordInput.confirmBody')}</p>
      </ConfirmDialog>
    </Section>
  );
}
