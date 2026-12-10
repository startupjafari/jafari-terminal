import { useEffect, useId, useState } from 'react';
import {
  Film,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  SatelliteDish,
  TerminalSquare,
  Timer,
  Trash2,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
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
import { FormGrid, PanelGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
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
import { useServerTable } from '../lib/use-server-table';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';
import { SectionPanel } from '../ui/section-panel';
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
  // A link may narrow the table to one gateway (`/gateways?id=`).
  const focusParam = useLocation().search.get('id') || null;
  const table = useServerTable({
    key: 'gateways',
    fetch: (q) => api.pageGateways(q),
    initialFilters: { id: focusParam },
    pollMs: POLL_MS,
  });
  const query = table.query;
  const now = useTicker(5000);
  const focusId = table.filters.id;
  const setFocusId = (id: string | null) => table.setFilters({ id });
  const [editing, setEditing] = useState<Gateway | 'new'>();
  const [enrolling, setEnrolling] = useState<Gateway>();
  const [deleting, setDeleting] = useState<Gateway>();
  const action = useAction();
  const resetFilters = () => {
    table.reset();
    // `reset` goes back to the start filters, which hold the linked gateway.
    setFocusId(null);
  };

  // The tiles count the whole space (the server's clock judges «silent»),
  // whatever the search or a link has narrowed the table to.
  const page = query.data;
  const stale = table.count('stale') ?? 0;
  const setup = table.count('setup') ?? 0;

  const columns: Column<Gateway>[] = [
    {
      id: 'name',
      header: t('gateways.col.name'),
      sortable: true,
      cell: (g) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">{g.name}</span>
          <span className="font-mono text-xs leading-4 whitespace-nowrap text-muted-foreground">
            {g.address}
          </span>
        </div>
      ),
    },
    {
      id: 'egress',
      header: t('gateways.col.egress'),
      cell: (g) => (
        <ul className="flex flex-col gap-0.5 font-mono text-mono whitespace-nowrap">
          {g.egressAddresses.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      ),
    },
    {
      id: 'state',
      header: t('gateways.col.state'),
      sortable: true,
      cell: (g) => (
        <div className="flex flex-col items-start gap-1">
          <GatewayHealthBadge gateway={g} now={now} />
          <span className="text-xs leading-4 text-muted-foreground">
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
      className: 'whitespace-nowrap',
      sortable: true,
      cell: (g) => (
        <div className="flex flex-col gap-0.5">
          <time title={formatTime(g.lastSeenAt)}>{formatAgo(g.lastSeenAt, now)}</time>
          {g.version && (
            <span className="text-xs leading-4 text-muted-foreground">
              {t('gateways.col.version')} <span className="font-mono">{g.version}</span>
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'live',
      header: t('gateways.col.live'),
      className: 'whitespace-nowrap',
      numeric: true,
      sortable: true,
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
      className: 'w-32',
      actions: true,
      cell: (g) => (
        <>
          <IconButton
            label={g.enrolled ? t('gateways.reenroll') : t('gateways.enroll')}
            icon={<Unplug />}
            // A gateway that was never enrolled has one thing to do: this.
            variant={g.enrolled ? 'ghost' : 'primary'}
            onClick={() => setEnrolling(g)}
          />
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
      <StatGrid>
        <MetricTile
          icon={Network}
          label={t('gateways.kpi.total')}
          value={page?.unfiltered}
          hint={page ? t('gateways.kpi.totalHint', { n: table.count('enrolled') ?? 0 }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={SatelliteDish}
          tone="success"
          label={t('gateways.kpi.online')}
          value={table.count('online')}
          hint={t('gateways.kpi.onlineHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={TriangleAlert}
          tone={stale ? 'danger' : setup ? 'warning' : 'default'}
          label={t('gateways.kpi.attention')}
          value={page ? stale + setup : undefined}
          hint={page ? t('gateways.kpi.attentionHint', { stale, setup }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={TerminalSquare}
          tone="info"
          label={t('gateways.kpi.live')}
          value={table.count('live')}
          hint={t('gateways.kpi.liveHint')}
          loading={query.loading}
        />
      </StatGrid>

      {focusId && (
        <Alert variant="info" role="status" className="shrink-0">
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 text-foreground">
            <span className="min-w-0 flex-1">{t('gateways.focused')}</span>
            <Button variant="link" className="h-auto p-0" onClick={() => setFocusId(null)}>
              {t('servers.focused.showAll')}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <Toolbar
        actions={
          page && (
            <ToolbarCount>
              {t('groups.count', { shown: page.total, total: page.unfiltered })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={table.search}
          onValueChange={table.setSearch}
          placeholder={t('gateways.search')}
          disabled={!page?.unfiltered}
        />
      </Toolbar>
      <QueryView
        query={query}
        fill={false}
        skeletonRows={3}
        skeletonColumns={manage ? 6 : 5}
        isEmpty={(p) => p.unfiltered === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<Network />}
            title={t('gateways.empty.title')}
            description={t('gateways.empty.description')}
            action={
              manage ? (
                <Button onClick={() => setEditing('new')}>
                  <Plus aria-hidden />
                  {t('gateways.add')}
                </Button>
              ) : undefined
            }
          />
        }
      >
        {() => (
          <DataTable
            caption={t('nav.gateways')}
            columns={columns}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={query.refreshing}
            rowKey={(g) => g.id}
            empty={<EmptyState kind="filtered" onResetFilter={resetFilters} />}
            footer={<p className="text-xs leading-4 text-pretty">{t('gateways.how')}</p>}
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
      size="lg"
      onOpenChange={(open) => !open && onClose(false)}
      title={gateway ? t('gateways.edit', { name: gateway.name }) : t('gateways.add')}
      submitLabel={gateway ? t('common.save') : t('gateways.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <FormGrid>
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
        {hostChanged && (
          <Alert variant="warning" role="note" className="col-span-full">
            <AlertDescription className="text-foreground">
              {t('gateways.form.hostChanged')}
            </AlertDescription>
          </Alert>
        )}
        <Field
          className="col-span-full"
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
        <div className="col-span-full flex flex-col gap-2 rounded-xl bg-muted/60 p-4 text-xs leading-4 text-pretty text-muted-foreground">
          <p className="text-sm leading-5 font-medium text-foreground">
            {t('gateways.egress.title')}
          </p>
          <p>{t('gateways.egress.what')}</p>
          <p>{t('gateways.egress.sameNetwork')}</p>
          <p className="text-warning">{t('gateways.egress.nat')}</p>
          <p>{t('gateways.egress.several')}</p>
        </div>
      </FormGrid>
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
      size="lg"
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
          <Alert variant="warning" role="status">
            <AlertDescription className="text-foreground">
              {t('servers.enroll.once', { time: formatTime(token.expiresAt) })}
            </AlertDescription>
          </Alert>
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className="text-sm leading-5 font-medium">{t('servers.enroll.command')}</p>
            <CodeBlock
              value={token.installCommand}
              copyLabel={t('servers.enroll.copyCommand')}
              label={t('servers.enroll.command')}
              wrap={false}
            />
            <p className="text-xs leading-4 text-muted-foreground">
              {t('gateways.enrollDialog.commandHint')}
            </p>
          </div>
        </>
      ) : (
        <ol className="flex flex-col gap-3">
          {[
            t('gateways.enrollDialog.step1'),
            t('gateways.enrollDialog.step2'),
            t('gateways.enrollDialog.step3'),
          ].map((step, i) => (
            <li key={i} className="flex items-start gap-3 text-sm leading-5 text-pretty">
              <span
                aria-hidden
                className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold tabular-nums"
              >
                {i + 1}
              </span>
              <span className="min-w-0 flex-1 pt-0.5">{step}</span>
            </li>
          ))}
          {gateway.enrolled && (
            <li className="list-none">
              <Alert variant="warning" role="note">
                <AlertDescription className="text-foreground">
                  {t('gateways.enrollDialog.already')}
                </AlertDescription>
              </Alert>
            </li>
          )}
        </ol>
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

/** One number of the settings: the label carries the unit, the hint the range. */
function NumberField({
  field,
  form,
  setForm,
  owner,
  error,
}: {
  field: (typeof NUMBER_FIELDS)[number];
  form: SettingsForm;
  setForm: (next: SettingsForm) => void;
  owner: boolean;
  error: string | undefined;
}) {
  return (
    <Field
      label={`${t(`gwSettings.${field.key}` as MessageKey)}, ${t(field.unit)}`}
      hint={hintFor(field.key, form[field.key])}
      error={error}
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          value={form[field.key]}
          inputMode="decimal"
          disabled={!owner}
          className="font-mono tabular-nums"
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => setForm({ ...form, [field.key]: e.target.value.replace(/[^\d.]/g, '') })}
        />
      )}
    </Field>
  );
}

const RECORDING_FIELDS = NUMBER_FIELDS.slice(0, 2);
const LIMIT_FIELDS = NUMBER_FIELDS.slice(2);

/**
 * `recordInput`, retention and session limits: the owner edits, admin and auditor
 * read. Two equal panels — what is recorded and kept, when a session is ended —
 * that reach the bottom of the page; Save / Undo stand in the section's heading
 * row and belong to the one form both panels are in.
 */
function GatewaySettingsSection() {
  const api = useApi();
  const me = useMe();
  const owner = me.member.role === 'owner';
  const query = useQuery(() => api.getGatewaySettings(), 'gateway-settings');
  const action = useAction({ inlineError: true, withReason: true });
  const [form, setForm] = useState<SettingsForm>();
  const [confirmInput, setConfirmInput] = useState(false);
  const [tried, setTried] = useState(false);
  const formId = useId();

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
  const errorOf = (f: (typeof NUMBER_FIELDS)[number]) =>
    tried && bad.includes(f.setting) ? t('gwSettings.outOfRange') : undefined;

  return (
    <Section
      className="flex-[1_0_auto]"
      title={t('gwSettings.title')}
      description={owner ? t('gwSettings.description') : t('gwSettings.readOnly')}
      actions={
        owner &&
        form && (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={!dirty || action.busy}
              onClick={() => stored && setForm(toForm(stored))}
            >
              {t('gwSettings.reset')}
            </Button>
            <Button type="submit" form={formId} loading={action.busy} disabled={!dirty}>
              {t('common.save')}
            </Button>
          </>
        )
      }
    >
      <QueryView query={query} skeletonRows={3}>
        {() =>
          form ? (
            <form
              id={formId}
              className="flex min-w-0 flex-[1_0_auto] flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
              noValidate
            >
              {action.error && (
                <Alert variant="destructive" className="shrink-0">
                  <AlertDescription>{action.error}</AlertDescription>
                </Alert>
              )}
              <PanelGrid fill>
                <SectionPanel
                  icon={<Film />}
                  title={t('gwSettings.panel.recording')}
                  subtitle={t('gwSettings.panel.recordingHint')}
                  bodyClassName="gap-4"
                >
                  <div
                    className={cn(
                      'flex flex-col gap-1 rounded-xl border px-4 pt-1 pb-3',
                      form.recordInput
                        ? 'border-destructive bg-destructive/10'
                        : 'border-destructive/30 bg-destructive/5',
                    )}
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
                    <p
                      role="note"
                      className="text-xs leading-4 font-medium text-pretty text-destructive"
                    >
                      {t('gwSettings.recordInput.warning')}
                    </p>
                  </div>
                  <FormGrid>
                    {RECORDING_FIELDS.map((f) => (
                      <NumberField
                        key={f.key}
                        field={f}
                        form={form}
                        setForm={setForm}
                        owner={owner}
                        error={errorOf(f)}
                      />
                    ))}
                  </FormGrid>
                </SectionPanel>
                <SectionPanel
                  icon={<Timer />}
                  title={t('gwSettings.panel.limits')}
                  subtitle={t('gwSettings.panel.limitsHint')}
                >
                  <FormGrid columns={1}>
                    {LIMIT_FIELDS.map((f) => (
                      <NumberField
                        key={f.key}
                        field={f}
                        form={form}
                        setForm={setForm}
                        owner={owner}
                        error={errorOf(f)}
                      />
                    ))}
                  </FormGrid>
                </SectionPanel>
              </PanelGrid>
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
