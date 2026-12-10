import { useMemo, useState, type ReactNode } from 'react';
import {
  CircleCheck,
  Crosshair,
  Network,
  Pencil,
  Plus,
  Server,
  Trash2,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import type {
  EnrollmentToken,
  Environment,
  OsUser,
  ServerGroup,
  TeamServer,
  TeamServerInput,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useLocation } from '../app/router';
import { AgentCell, AgentProblemList, ENFORCEMENT_TEXT } from '../components/agent-state';
import { AgentHealthBadge, EnvBadge } from '../components/badges';
import { ChipsInput } from '../components/chips-input';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field, ToggleRow } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import {
  DialogStack,
  FormSection,
  LabelledBlock,
  MonoValue,
  StepList,
} from '../components/infra-bits';
import { DetailsList, FormGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { countActive, FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { PendingBadge, PendingChangesNotice, usePendingChanges } from '../components/pending';
import { PrincipalsEditor } from '../components/principals-editor';
import { ServerGatewayDialog } from '../components/server-gateway';
import { t, type MessageKey } from '../i18n';
import { enforcementState } from '../lib/enforcement';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { agentHealth } from '../lib/health';
import {
  ENV_PRINCIPAL,
  ENVIRONMENTS,
  knownPrincipals,
  normalizeOsUsers,
  osUsersValid,
} from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { titleIfTruncated } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import { ToggleSwitch } from '../ui/toggle-switch';

const NO_GROUP = '__none';
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252}[A-Za-z0-9])?$/;

type EnvFilter = 'all' | Environment;

interface ServersData {
  servers: TeamServer[];
  groups: ServerGroup[];
}

export function ServersScreen() {
  const api = useApi();
  const query = useQuery(async (): Promise<ServersData> => {
    const [servers, groups] = await Promise.all([api.listServers(), api.listGroups()]);
    return { servers, groups };
  }, 'servers');
  const pending = usePendingChanges(['server.update']);
  // Deep link from a notification: `/servers?id=<server id>` shows that server.
  const [focusId, setFocusId] = useState(useLocation().search.get('id') ?? '');
  const [search, setSearch] = useState('');
  const [env, setEnv] = useState<EnvFilter>('all');
  const [editing, setEditing] = useState<TeamServer | 'new'>();
  const [enrolling, setEnrolling] = useState<TeamServer>();
  const [deleting, setDeleting] = useState<TeamServer>();
  const [gatewayOf, setGatewayOf] = useState<TeamServer>();
  const [detailsId, setDetailsId] = useState<string>();
  const action = useAction();
  const now = nowUnix();

  const all = query.data?.servers;
  const groups = query.data?.groups ?? [];
  const groupName = (s: TeamServer) => groups.find((g) => g.id === s.groupId)?.name;
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (all ?? []).filter((s) => {
      if (focusId && s.id !== focusId) return false;
      if (env !== 'all' && s.environment !== env) return false;
      if (!q) return true;
      return [s.name, s.host, s.notes, ...s.osUsers.map((u) => u.user)].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [all, search, env, focusId]);
  const details = all?.find((s) => s.id === detailsId);

  const enrolled = all?.filter((s) => s.agent.enrolled) ?? [];
  const healthy = enrolled.filter((s) => agentHealth(s) === 'ok').length;
  const attention = enrolled.length - healthy;

  const columns: Column<TeamServer>[] = [
    {
      id: 'name',
      header: t('servers.col.name'),
      className: 'w-[30%]',
      sortValue: (s) => s.name,
      cell: (s) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <EnvBadge env={s.environment} />
            <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
              {s.name}
            </span>
            <PendingBadge changes={pending.data} targetId={s.id} />
          </span>
          <span
            className="truncate font-mono text-xs text-muted-foreground"
            onMouseEnter={titleIfTruncated}
          >
            {s.host}:{s.port}
          </span>
        </div>
      ),
    },
    {
      id: 'access',
      header: t('servers.col.access'),
      className: 'w-[20%]',
      sortValue: (s) => groupName(s) ?? '',
      cell: (s) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate" onMouseEnter={titleIfTruncated}>
            {groupName(s) ?? (
              <span className="text-subtle-foreground">{t('servers.form.noGroup')}</span>
            )}
          </span>
          {s.osUsers.length > 0 ? (
            <span
              className="truncate font-mono text-xs text-muted-foreground"
              onMouseEnter={titleIfTruncated}
            >
              {s.osUsers.map((u) => u.user).join(', ')}
            </span>
          ) : (
            <span className="truncate text-xs text-warning" onMouseEnter={titleIfTruncated}>
              {t('servers.noOsUsers')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'agent',
      header: t('servers.col.agent'),
      sortValue: (s) => agentHealth(s),
      cell: (s) => <AgentCell server={s} now={now} />,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-44',
      actions: true,
      cell: (s) => (
        <>
          <IconButton
            label={t('servers.enroll.action')}
            icon={<Unplug />}
            onClick={() => setEnrolling(s)}
          />
          <IconButton
            label={t('serverGw.open', { name: s.name })}
            icon={<Network />}
            onClick={() => setGatewayOf(s)}
          />
          <IconButton
            label={t('servers.edit', { name: s.name })}
            icon={<Pencil />}
            onClick={() => setEditing(s)}
          />
          <IconButton
            label={t('servers.delete.action', { name: s.name })}
            icon={<Trash2 />}
            variant="danger"
            onClick={() => setDeleting(s)}
          />
        </>
      ),
    },
  ];

  const resetFilters = () => {
    setSearch('');
    setEnv('all');
    setFocusId('');
  };
  const addButton = (
    <Button onClick={() => setEditing('new')}>
      <Plus aria-hidden />
      {t('servers.add')}
    </Button>
  );
  const filters = (
    <FilterPanel
      label={t('filterPanel.title')}
      active={countActive({ env })}
      onReset={() => setEnv('all')}
    >
      <FilterField label={t('servers.form.environment')}>
        {(id) => (
          <Select value={env} onValueChange={(v) => setEnv(v as EnvFilter)}>
            <SelectTrigger id={id} disabled={!all?.length}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('servers.filter.allEnvs')}</SelectItem>
              {ENVIRONMENTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {t(`env.${e}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
    </FilterPanel>
  );

  return (
    <Page
      title={t('nav.servers')}
      subtitle={t('servers.subtitle')}
      actions={
        <>
          {filters}
          {addButton}
        </>
      }
    >
      <StatGrid>
        <MetricTile
          icon={Server}
          label={t('servers.kpi.total')}
          value={all?.length}
          hint={
            all
              ? t('servers.kpi.totalHint', {
                  n: all.filter((s) => s.environment === 'production').length,
                })
              : ''
          }
          loading={query.loading}
        />
        <MetricTile
          icon={CircleCheck}
          tone="success"
          label={t('servers.kpi.healthy')}
          value={all ? healthy : undefined}
          hint={all ? t('servers.kpi.healthyHint', { n: enrolled.length }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={TriangleAlert}
          tone={attention ? 'danger' : 'default'}
          label={t('servers.kpi.attention')}
          value={all ? attention : undefined}
          hint={t('servers.kpi.attentionHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Unplug}
          tone="info"
          label={t('servers.kpi.noAgent')}
          value={all ? all.length - enrolled.length : undefined}
          hint={t('servers.kpi.noAgentHint')}
          loading={query.loading}
        />
      </StatGrid>

      <PendingChangesNotice changes={pending.data} />
      {focusId && (
        <div
          role="status"
          className="flex min-h-12 shrink-0 flex-wrap items-center gap-3 rounded-xl border border-border bg-muted/50 px-4 py-2.5 text-sm"
        >
          <Crosshair className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">{t('servers.focused')}</span>
          <Button variant="link" className="h-auto shrink-0 p-0" onClick={() => setFocusId('')}>
            {t('servers.focused.showAll')}
          </Button>
        </div>
      )}

      <Toolbar
        actions={
          all && (
            <ToolbarCount>
              {t('groups.count', { shown: filtered.length, total: all.length })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={search}
          onValueChange={setSearch}
          placeholder={t('servers.search')}
          disabled={!all?.length}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={4}
        isEmpty={(d) => d.servers.length === 0}
        empty={
          <EmptyState
            bordered
            icon={<Server />}
            title={t('servers.empty.title')}
            description={t('servers.empty.description')}
            action={addButton}
          />
        }
      >
        {() => (
          <DataTable
            fill
            fixed
            caption={t('nav.servers')}
            columns={columns}
            rows={filtered}
            rowKey={(s) => s.id}
            onRowClick={(s) => setDetailsId(s.id)}
            rowLabel={(s) => t('servers.details.open', { name: s.name })}
            initialSort={{ key: 'name', dir: 'asc' }}
            empty={<EmptyState kind="filtered" onResetFilter={resetFilters} />}
          />
        )}
      </QueryView>

      <ServerDetailsSheet
        server={details}
        group={details ? groupName(details) : undefined}
        now={now}
        onClose={() => setDetailsId(undefined)}
        onEnroll={(s) => {
          setDetailsId(undefined);
          setEnrolling(s);
        }}
        onEdit={(s) => {
          setDetailsId(undefined);
          setEditing(s);
        }}
      />
      {editing && (
        <ServerDialog
          server={editing === 'new' ? undefined : editing}
          groups={groups}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) {
              query.reload();
              pending.reload();
            }
          }}
        />
      )}
      {enrolling && <EnrollDialog server={enrolling} onClose={() => setEnrolling(undefined)} />}
      {gatewayOf && (
        <ServerGatewayDialog server={gatewayOf} onClose={() => setGatewayOf(undefined)} />
      )}
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        title={t('servers.delete.title', { name: deleting?.name ?? '' })}
        confirmLabel={t('common.delete')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void action
            .run(() => api.deleteServer(target.id), t('servers.deleted', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setDeleting(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>{t('servers.delete.effect')}</p>
      </ConfirmDialog>
    </Page>
  );
}

/**
 * Everything the catalog knows about one server, in a modal window: the table shows
 * two lines per cell, the rest (notes, principals of every OS user, the agent's
 * versions and all of its problems) is here.
 */
function ServerDetailsSheet({
  server,
  group,
  now,
  onClose,
  onEnroll,
  onEdit,
}: {
  server: TeamServer | undefined;
  group: string | undefined;
  now: number;
  onClose: () => void;
  onEnroll: (server: TeamServer) => void;
  onEdit: (server: TeamServer) => void;
}) {
  return (
    <Dialog open={server !== undefined} onOpenChange={(open) => !open && onClose()}>
      {server && (
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle className="flex min-w-0 items-center gap-2">
              <EnvBadge env={server.environment} />
              <span className="min-w-0 break-words">{server.name}</span>
            </DialogTitle>
            <DialogDescription>
              {server.notes || t(`env.${server.environment}` as MessageKey)}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-6">
            <ServerFacts server={server} group={group} now={now} />
          </DialogBody>
          <DialogFooter className="grid grid-cols-2">
            <Button variant="outline" onClick={() => onEnroll(server)}>
              <Unplug aria-hidden />
              {t('servers.enroll.action')}
            </Button>
            <Button onClick={() => onEdit(server)}>
              <Pencil aria-hidden />
              {t('servers.details.edit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function SheetBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm leading-5 font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function ServerFacts({
  server,
  group,
  now,
}: {
  server: TeamServer;
  group: string | undefined;
  now: number;
}) {
  const a = server.agent;
  const enforcement = enforcementState(server);
  const dash = <span className="text-subtle-foreground">—</span>;
  return (
    <>
      <SheetBlock title={t('servers.details.server')}>
        <DetailsList
          layout="rows"
          items={[
            {
              label: t('servers.col.host'),
              value: (
                <MonoValue
                  value={`${server.host}:${server.port}`}
                  copyLabel={t('servers.details.copyHost')}
                />
              ),
            },
            {
              label: t('servers.form.environment'),
              value: t(`env.${server.environment}` as MessageKey),
            },
            { label: t('servers.col.group'), value: group ?? t('servers.form.noGroup') },
            {
              label: t('servers.enforce.title'),
              value: (
                <span className={ENFORCEMENT_TEXT[enforcement.kind]}>
                  {t(`enforcement.${enforcement.kind}` as MessageKey)}
                </span>
              ),
            },
          ]}
        />
      </SheetBlock>

      <SheetBlock title={t('servers.col.osUsers')}>
        {server.osUsers.length || server.breakGlassUsers?.length ? (
          <DetailsList
            layout="rows"
            items={[
              ...server.osUsers.map((u) => ({
                label: <span className="font-mono text-mono text-foreground">{u.user}</span>,
                value: u.principals.join(', '),
                mono: true,
              })),
              ...(server.breakGlassUsers ?? []).map((user) => ({
                label: <span className="font-mono text-mono text-destructive">{user}</span>,
                value: (
                  <span className="text-destructive" title={t('servers.breakGlass.hint')}>
                    break-glass
                  </span>
                ),
                mono: true,
              })),
            ]}
          />
        ) : (
          <p className="text-sm text-warning">{t('servers.noOsUsers')}</p>
        )}
      </SheetBlock>

      <SheetBlock title={t('servers.col.agent')}>
        <DetailsList
          layout="rows"
          items={[
            {
              label: t('servers.details.state'),
              value: <AgentHealthBadge health={agentHealth(server)} />,
            },
            a.enrolled && {
              label: t('servers.col.lastSeen'),
              value: <span title={formatTime(a.lastSeenAt)}>{formatAgo(a.lastSeenAt, now)}</span>,
            },
            a.enrolled && {
              label: t('servers.details.krl'),
              value: (
                <span className="tabular-nums">
                  {a.expectedKrlVersion
                    ? t('servers.details.ofExpected', {
                        applied: a.krlVersion ?? '—',
                        expected: a.expectedKrlVersion,
                      })
                    : (a.krlVersion ?? dash)}
                </span>
              ),
            },
            a.enrolled && {
              label: t('servers.details.config'),
              value: (
                <span className="tabular-nums">
                  {a.expectedConfigVersion != null
                    ? t('servers.details.ofExpected', {
                        applied: a.appliedConfigVersion ?? '—',
                        expected: a.expectedConfigVersion,
                      })
                    : (a.appliedConfigVersion ?? dash)}
                </span>
              ),
            },
            a.enrolled && {
              label: t('servers.details.version'),
              value: a.agentVersion ? (
                <span className="font-mono text-mono">{a.agentVersion}</span>
              ) : (
                dash
              ),
            },
            a.enrolled && {
              label: t('servers.details.hostCert'),
              value: a.hostCertificate
                ? t('servers.details.hostCert.yes')
                : t('servers.details.hostCert.no'),
            },
          ]}
        />
        <AgentProblemList server={server} />
      </SheetBlock>
    </>
  );
}

function ServerDialog({
  server,
  groups,
  onClose,
}: {
  server: TeamServer | undefined;
  groups: readonly ServerGroup[];
  onClose: (saved: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [name, setName] = useState(server?.name ?? '');
  const [host, setHost] = useState(server?.host ?? '');
  const [port, setPort] = useState(String(server?.port ?? 22));
  const [environment, setEnvironment] = useState<Environment>(server?.environment ?? 'development');
  const [groupId, setGroupId] = useState<string>(server?.groupId ?? NO_GROUP);
  const [notes, setNotes] = useState(server?.notes ?? '');
  const [osUsers, setOsUsers] = useState<OsUser[]>(
    server?.osUsers ?? [{ user: '', principals: [ENV_PRINCIPAL.development] }],
  );
  const [enforce, setEnforce] = useState(server?.enforceCertificatesOnly ?? false);
  const [breakGlassUsers, setBreakGlassUsers] = useState<string[]>(server?.breakGlassUsers ?? []);
  const [tried, setTried] = useState(false);

  const portNumber = Number(port);
  const errors = {
    name: name.trim() ? undefined : t('common.required'),
    host: HOST_RE.test(host.trim()) ? undefined : t('servers.form.hostInvalid'),
    port:
      Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535
        ? undefined
        : t('servers.form.portInvalid'),
  };
  const valid = !errors.name && !errors.host && !errors.port && osUsersValid(osUsers);

  const submit = () => {
    setTried(true);
    if (!valid) return;
    const input: TeamServerInput = {
      name: name.trim(),
      host: host.trim(),
      port: portNumber,
      environment,
      groupId: groupId === NO_GROUP ? null : groupId,
      osUsers: normalizeOsUsers(osUsers),
      notes: notes.trim(),
      enforceCertificatesOnly: enforce,
      breakGlassUsers,
    };
    const saved = t('servers.saved', { name: input.name });
    if (server) {
      // Four-eyes: a change of who gets into a production server may only be proposed.
      void action
        .gated(() => api.updateServer(server.id, input), saved)
        .then((result) => result !== 'failed' && onClose(true));
    } else {
      void action.run(() => api.createServer(input), saved).then((ok) => ok && onClose(true));
    }
  };

  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => !open && onClose(false)}
      title={server ? t('servers.edit', { name: server.name }) : t('servers.add')}
      submitLabel={server ? t('common.save') : t('servers.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <DialogStack>
        <FormGrid>
          <Field label={t('servers.form.name')} error={tried ? errors.name : undefined}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={name}
                autoFocus
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('servers.form.environment')}>
            {({ id }) => (
              <Select value={environment} onValueChange={(v) => setEnvironment(v as Environment)}>
                <SelectTrigger id={id}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENVIRONMENTS.map((e) => (
                    <SelectItem key={e} value={e}>
                      {t(`env.${e}` as MessageKey)} ({ENV_PRINCIPAL[e]})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field
            label={t('servers.form.host')}
            hint={t('servers.form.hostHint')}
            error={tried ? errors.host : undefined}
          >
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={host}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                className="font-mono"
                onChange={(e) => setHost(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('servers.form.port')} error={tried ? errors.port : undefined}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={port}
                inputMode="numeric"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                className="font-mono"
                onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </Field>
          <Field label={t('servers.form.group')} hint={t('servers.form.groupHint')}>
            {({ id, describedBy }) => (
              <Select value={groupId} onValueChange={setGroupId}>
                <SelectTrigger id={id} aria-describedby={describedBy}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_GROUP}>{t('servers.form.noGroup')}</SelectItem>
                  {groups.map((g) => (
                    <SelectItem key={g.id} value={g.id}>
                      {g.name} ({g.principal})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label={t('servers.form.notes')}>
            {({ id }) => (
              <Textarea
                id={id}
                rows={1}
                className="min-h-10"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            )}
          </Field>
        </FormGrid>
        <FormSection title={t('principals.title')} description={t('principals.description')}>
          <PrincipalsEditor
            value={osUsers}
            onChange={setOsUsers}
            suggestions={knownPrincipals(groups)}
            showErrors={tried}
          />
        </FormSection>
        <FormSection title={t('servers.enforce.title')}>
          <div className="-my-2.5">
            <ToggleRow
              htmlFor="server-enforce"
              label={t('servers.enforce.label')}
              description={t('servers.enforce.description')}
              control={<ToggleSwitch id="server-enforce" checked={enforce} onChange={setEnforce} />}
            />
          </div>
          <Alert variant="warning" role="note">
            <TriangleAlert aria-hidden />
            <AlertDescription>{t('servers.enforce.safety')}</AlertDescription>
          </Alert>
          {server && (server.enforceCertificatesOnly ?? false) !== enforce && (
            <p className="text-xs leading-4 text-pretty text-muted-foreground">
              {enforce ? t('servers.enforce.willPend') : t('servers.enforce.willOff')}
            </p>
          )}
        </FormSection>
        <FormSection tone="danger" title={t('servers.breakGlass.title')}>
          <Field label={t('servers.breakGlass.users')} hint={t('servers.breakGlass.hint')}>
            {({ id, describedBy }) => (
              <ChipsInput
                id={id}
                describedBy={describedBy}
                values={breakGlassUsers}
                onChange={setBreakGlassUsers}
                placeholder="root"
                ariaLabel={t('servers.breakGlass.users')}
                validate={(v) =>
                  /^[a-z_][a-z0-9_.-]{0,31}$/.test(v) ? undefined : t('servers.breakGlass.invalid')
                }
              />
            )}
          </Field>
        </FormSection>
        {environment === 'production' && server && (
          <p className="text-xs leading-4 text-pretty text-muted-foreground">
            {t('servers.fourEyesHint')}
          </p>
        )}
      </DialogStack>
    </FormDialog>
  );
}

function EnrollDialog({ server, onClose }: { server: TeamServer; onClose: () => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [token, setToken] = useState<EnrollmentToken>();

  const generate = () => {
    void action.run(async () => {
      setToken(await api.enrollServer(server.id));
    });
  };

  return (
    <FormDialog
      open
      size="lg"
      onOpenChange={(open) => !open && onClose()}
      title={t('servers.enroll.title', { name: server.name })}
      description={t('servers.enroll.description')}
      submitLabel={t('servers.enroll.generate')}
      hideSubmit={token !== undefined}
      busy={action.busy}
      error={action.error}
      onSubmit={generate}
    >
      {token ? (
        <>
          <Alert variant="warning" role="status">
            <TriangleAlert aria-hidden />
            <AlertDescription>
              {t('servers.enroll.once', { time: formatTime(token.expiresAt) })}
            </AlertDescription>
          </Alert>
          <LabelledBlock label={t('servers.enroll.command')} hint={t('servers.enroll.commandHint')}>
            <CodeBlock
              value={token.installCommand}
              copyLabel={t('servers.enroll.copyCommand')}
              label={t('servers.enroll.command')}
              wrap={false}
            />
          </LabelledBlock>
          <LabelledBlock label={t('servers.enroll.token')}>
            <CodeBlock value={token.token} copyLabel={t('servers.enroll.copyToken')} />
          </LabelledBlock>
        </>
      ) : (
        <>
          <StepList
            steps={[
              t('servers.enroll.step1'),
              t('servers.enroll.step2'),
              t('servers.enroll.step3'),
            ]}
          />
          {server.agent.enrolled && (
            <Alert variant="warning" role="note">
              <TriangleAlert aria-hidden />
              <AlertDescription>{t('servers.enroll.already')}</AlertDescription>
            </Alert>
          )}
        </>
      )}
    </FormDialog>
  );
}
