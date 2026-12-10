import { useMemo, useState } from 'react';
import { Network, Pencil, Plus, Server, Trash2, Unplug } from 'lucide-react';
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
import { AgentCell } from '../components/agent-state';
import { EnvBadge } from '../components/badges';
import { ChipsInput } from '../components/chips-input';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field, ToggleRow } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { PendingBadge, PendingChangesNotice, usePendingChanges } from '../components/pending';
import { PrincipalsEditor } from '../components/principals-editor';
import { ServerGatewayDialog } from '../components/server-gateway';
import { t, type MessageKey } from '../i18n';
import { formatTime, nowUnix } from '../lib/format';
import {
  ENV_PRINCIPAL,
  ENVIRONMENTS,
  knownPrincipals,
  normalizeOsUsers,
  osUsersValid,
} from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { ToggleSwitch } from '../ui/toggle-switch';

const NO_GROUP = '__none';
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252}[A-Za-z0-9])?$/;

type EnvFilter = 'all' | Environment;

export function ServersScreen() {
  const api = useApi();
  const query = useQuery(async () => {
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
  const action = useAction();
  const now = nowUnix();

  const groups = query.data?.groups ?? [];
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (query.data?.servers ?? []).filter((s) => {
      if (focusId && s.id !== focusId) return false;
      if (env !== 'all' && s.environment !== env) return false;
      if (!q) return true;
      return [s.name, s.host, s.notes, ...s.osUsers.map((u) => u.user)].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [query.data, search, env, focusId]);

  const columns: Column<TeamServer>[] = [
    {
      id: 'name',
      header: t('servers.col.name'),
      cell: (s) => (
        <div className="min-w-0">
          <p className="flex items-center gap-2">
            <EnvBadge env={s.environment} />
            <span className="truncate font-medium">{s.name}</span>
            <PendingBadge changes={pending.data} targetId={s.id} />
          </p>
          {s.notes && <p className="truncate text-caption text-muted-foreground">{s.notes}</p>}
        </div>
      ),
    },
    {
      id: 'host',
      header: t('servers.col.host'),
      cell: (s) => (
        <span className="font-mono text-mono whitespace-nowrap">
          {s.host}:{s.port}
        </span>
      ),
    },
    {
      id: 'group',
      header: t('servers.col.group'),
      cell: (s) =>
        groups.find((g) => g.id === s.groupId)?.name ?? (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    {
      id: 'users',
      header: t('servers.col.osUsers'),
      cell: (s) =>
        s.osUsers.length || s.breakGlassUsers?.length ? (
          <ul className="flex flex-col font-mono text-mono">
            {s.osUsers.map((u) => (
              <li key={u.user}>
                {u.user} <span className="text-muted-foreground">← {u.principals.join(', ')}</span>
              </li>
            ))}
            {s.breakGlassUsers?.map((user) => (
              <li
                key={`bg-${user}`}
                className="text-destructive"
                title={t('servers.breakGlass.hint')}
              >
                {user} ← break-glass
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-warning">{t('servers.noOsUsers')}</span>
        ),
    },
    {
      id: 'agent',
      header: t('servers.col.agent'),
      cell: (s) => <AgentCell server={s} now={now} />,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (s) => (
        <>
          <Button variant="outline" onClick={() => setEnrolling(s)}>
            <Unplug aria-hidden />
            {t('servers.enroll.action')}
          </Button>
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

  const filteredOut = search !== '' || env !== 'all' || focusId !== '';
  return (
    <Page
      title={t('nav.servers')}
      subtitle={t('servers.subtitle')}
      actions={
        <>
          <Select value={env} onValueChange={(v) => setEnv(v as EnvFilter)}>
            <SelectTrigger className="w-44" aria-label={t('servers.form.environment')}>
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
          <SearchInput value={search} onValueChange={setSearch} className="w-56" />
          <Button onClick={() => setEditing('new')}>
            <Plus aria-hidden />
            {t('servers.add')}
          </Button>
        </>
      }
    >
      <PendingChangesNotice changes={pending.data} />
      {focusId && (
        <p
          role="status"
          className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground"
        >
          {t('servers.focused')}
          <Button variant="link" className="h-auto p-0" onClick={() => setFocusId('')}>
            {t('servers.focused.showAll')}
          </Button>
        </p>
      )}
      <QueryView
        query={query}
        isEmpty={() => filtered.length === 0}
        empty={
          filteredOut ? (
            <EmptyState
              kind="filtered"
              bordered
              fill={false}
              onResetFilter={() => {
                setSearch('');
                setEnv('all');
                setFocusId('');
              }}
            />
          ) : (
            <EmptyState
              bordered
              fill={false}
              icon={<Server />}
              title={t('servers.empty.title')}
              description={t('servers.empty.description')}
              action={<Button onClick={() => setEditing('new')}>{t('servers.add')}</Button>}
            />
          )
        }
      >
        {() => (
          <DataTable
            caption={t('nav.servers')}
            columns={columns}
            rows={filtered}
            rowKey={(s) => s.id}
          />
        )}
      </QueryView>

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
      <div className="grid grid-cols-2 gap-3">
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
              size="sm"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          )}
        </Field>
      </div>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="text-label">{t('principals.title')}</legend>
        <p className="text-caption text-muted-foreground">{t('principals.description')}</p>
        <PrincipalsEditor
          value={osUsers}
          onChange={setOsUsers}
          suggestions={knownPrincipals(groups)}
          showErrors={tried}
        />
      </fieldset>
      <fieldset className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
        <legend className="px-1 text-label">{t('servers.enforce.title')}</legend>
        <ToggleRow
          htmlFor="server-enforce"
          label={t('servers.enforce.label')}
          description={t('servers.enforce.description')}
          control={<ToggleSwitch id="server-enforce" checked={enforce} onChange={setEnforce} />}
        />
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption">
          {t('servers.enforce.safety')}
        </p>
        {server && (server.enforceCertificatesOnly ?? false) !== enforce && (
          <p className="text-caption text-muted-foreground">
            {enforce ? t('servers.enforce.willPend') : t('servers.enforce.willOff')}
          </p>
        )}
      </fieldset>
      <fieldset className="flex min-w-0 flex-col gap-2 rounded-lg border border-destructive/40 p-3">
        <legend className="px-1 text-label text-destructive">
          {t('servers.breakGlass.title')}
        </legend>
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
      </fieldset>
      {environment === 'production' && server && (
        <p className="text-caption text-muted-foreground">{t('servers.fourEyesHint')}</p>
      )}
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
      wide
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
            <p className="text-caption text-muted-foreground">{t('servers.enroll.commandHint')}</p>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-label">{t('servers.enroll.token')}</p>
            <CodeBlock value={token.token} copyLabel={t('servers.enroll.copyToken')} />
          </div>
        </>
      ) : (
        <ul className="list-disc pl-5 text-body text-muted-foreground">
          <li>{t('servers.enroll.step1')}</li>
          <li>{t('servers.enroll.step2')}</li>
          <li>{t('servers.enroll.step3')}</li>
          {server.agent.enrolled && <li className="text-warning">{t('servers.enroll.already')}</li>}
        </ul>
      )}
    </FormDialog>
  );
}
