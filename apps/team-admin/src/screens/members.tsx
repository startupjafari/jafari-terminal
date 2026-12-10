import { useMemo, useState } from 'react';
import {
  KeyRound,
  Pencil,
  ShieldCheck,
  UserMinus,
  UserPlus,
  UserRoundCheck,
  UserRoundX,
  Users,
  UserX,
} from 'lucide-react';
import type { Member, Role } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe, useMeta } from '../app/session';
import { RoleBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { DetailsList, FormGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { countActive, FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { PendingBadge, PendingChangesNotice, usePendingChanges } from '../components/pending';
import { t, type MessageKey } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { titleIfTruncated } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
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
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'auditor'];
type RoleFilter = 'all' | Role;
type StatusFilter = 'all' | 'active' | 'inactive';
/** Sort order of the role column: the most powerful first. */
const ROLE_RANK: Record<Role, number> = { owner: 0, admin: 1, member: 2, auditor: 3 };
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** `MIN_INITIAL_PASSWORD_LEN` of the server: the member replaces it at first sign-in. */
const INITIAL_PASSWORD_MIN = 8;

/** Only the owner hands out or manages the roles that can change access for everyone. */
function privileged(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

function RoleSelect({
  id,
  value,
  onChange,
  allowOwner,
}: {
  id: string;
  value: Role;
  onChange: (role: Role) => void;
  /** The signed-in member is the owner: may give the owner and admin roles. */
  allowOwner: boolean;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as Role)}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ROLES.filter((r) => allowOwner || !privileged(r) || value === r).map((r) => (
          <SelectItem key={r} value={r}>
            {t(`role.${r}` as MessageKey)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function MembersScreen() {
  const api = useApi();
  const me = useMe();
  const meta = useMeta();
  const query = useQuery(() => api.listMembers(), 'members');
  const pending = usePendingChanges(['member.role', 'member.credentials.reset']);
  const reloadAll = () => {
    query.reload();
    pending.reload();
  };
  const [search, setSearch] = useState('');
  const [role, setRole] = useState<RoleFilter>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [viewing, setViewing] = useState<Member>();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Member>();
  const [offboarding, setOffboarding] = useState<Member>();
  const [resetting, setResetting] = useState<Member>();
  const action = useAction();
  const now = nowUnix();
  const isOwner = me.member.role === 'owner';

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (query.data ?? []).filter((m) => {
      if (role !== 'all' && m.role !== role) return false;
      if (status !== 'all' && m.active !== (status === 'active')) return false;
      if (!q) return true;
      return [m.login, m.email, m.displayName, ...m.idpGroups].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [query.data, search, role, status]);
  const all = query.data;
  const active = all?.filter((m) => m.active);
  const resetFilters = () => {
    setSearch('');
    setRole('all');
    setStatus('all');
  };

  const columns: Column<Member>[] = [
    {
      // Two lines: who it is, then the login and the address they sign in with.
      id: 'name',
      header: t('members.col.name'),
      sortValue: (m) => m.displayName.toLowerCase(),
      cell: (m) => (
        <div className="min-w-0">
          <p className="flex h-6 items-center gap-2 font-medium whitespace-nowrap">
            {m.displayName}
            {m.id === me.member.id && (
              <span className="text-caption font-normal text-muted-foreground">
                {t('members.you')}
              </span>
            )}
            <PendingBadge changes={pending.data} targetId={m.id} />
          </p>
          <p className="text-xs leading-4 whitespace-nowrap text-muted-foreground">
            <span className="font-mono">{m.login}</span>
            <span aria-hidden> · </span>
            {m.email}
          </p>
        </div>
      ),
    },
    {
      id: 'role',
      header: t('members.col.role'),
      sortValue: (m) => ROLE_RANK[m.role],
      cell: (m) => <RoleBadge role={m.role} />,
    },
    {
      id: 'status',
      header: t('members.col.status'),
      sortValue: (m) => m.active,
      cell: (m) => <StatusBadge active={m.active} />,
    },
    {
      // The first group and «+N»: the whole list is in the tooltip and in the details.
      id: 'groups',
      header: t('members.col.idpGroups'),
      cell: (m) =>
        m.idpGroups.length ? (
          <span
            className="flex items-center gap-1 whitespace-nowrap"
            title={
              m.idpGroups.length > 1
                ? t('members.groups.all', { list: m.idpGroups.join(', ') })
                : undefined
            }
          >
            <Badge variant="outline">{m.idpGroups[0]}</Badge>
            {m.idpGroups.length > 1 && (
              <Badge variant="secondary" className="tabular-nums">
                +{m.idpGroups.length - 1}
              </Badge>
            )}
          </span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    {
      id: 'seen',
      header: t('members.col.lastSeen'),
      className: 'whitespace-nowrap',
      sortValue: (m) => m.lastSeenAt,
      cell: (m) => <time title={formatTime(m.lastSeenAt)}>{formatAgo(m.lastSeenAt, now)}</time>,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-32',
      actions: true,
      cell: (m) => {
        // The server answers 403 to an admin who touches an owner or another admin.
        const ownerLocked = privileged(m.role) && !isOwner;
        return (
          <>
            {meta.localLoginEnabled && m.active && (
              <IconButton
                label={
                  m.id === me.member.id
                    ? t('members.reset.self')
                    : t('members.reset.action', { name: m.login })
                }
                icon={<KeyRound />}
                // The server: «you cannot reset your own credentials here».
                disabled={ownerLocked || m.id === me.member.id}
                onClick={() => setResetting(m)}
              />
            )}
            <IconButton
              label={t('members.edit', { name: m.login })}
              icon={<Pencil />}
              disabled={ownerLocked}
              onClick={() => setEditing(m)}
            />
            {m.active ? (
              <IconButton
                label={
                  m.id === me.member.id
                    ? t('members.offboard.self')
                    : t('members.offboard.action', { name: m.login })
                }
                icon={<UserMinus />}
                variant="danger"
                disabled={m.id === me.member.id || ownerLocked}
                onClick={() => setOffboarding(m)}
              />
            ) : (
              <IconButton
                label={t('members.reactivate', { name: m.login })}
                icon={<UserRoundCheck />}
                disabled={action.busy}
                onClick={() =>
                  void action
                    .gated(
                      () => api.patchMember(m.id, { displayName: null, role: null, active: true }),
                      t('members.reactivated', { name: m.login }),
                    )
                    .then((result) => result !== 'failed' && reloadAll())
                }
              />
            )}
          </>
        );
      },
    },
  ];

  const filters = (
    <FilterPanel
      label={t('filterPanel.title')}
      active={countActive({ role, status })}
      onReset={() => (setRole('all'), setStatus('all'))}
    >
      <FilterField label={t('members.col.role')}>
        {(id) => (
          <Select value={role} onValueChange={(v) => setRole(v as RoleFilter)}>
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('members.filter.allRoles')}</SelectItem>
              {ROLES.map((r) => (
                <SelectItem key={r} value={r}>
                  {t(`role.${r}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
      <FilterField label={t('members.col.status')}>
        {(id) => (
          <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('devices.filter.all')}</SelectItem>
              <SelectItem value="active">{t('members.status.active')}</SelectItem>
              <SelectItem value="inactive">{t('members.status.inactive')}</SelectItem>
            </SelectContent>
          </Select>
        )}
      </FilterField>
    </FilterPanel>
  );

  return (
    <Page
      title={t('nav.members')}
      subtitle={t('members.subtitle')}
      actions={
        <>
          {filters}
          <Button onClick={() => setCreating(true)}>
            <UserPlus aria-hidden />
            {t('members.add')}
          </Button>
        </>
      }
    >
      <StatGrid>
        <MetricTile
          icon={Users}
          label={t('members.kpi.total')}
          value={all?.length}
          hint={active ? t('members.kpi.totalHint', { n: active.length }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={ShieldCheck}
          tone="info"
          label={t('members.kpi.privileged')}
          value={active?.filter((m) => privileged(m.role)).length}
          hint={
            active
              ? t('members.kpi.privilegedHint', {
                  n: active.filter((m) => m.role === 'owner').length,
                })
              : ''
          }
          loading={query.loading}
        />
        <MetricTile
          icon={UserRoundX}
          tone="warning"
          label={t('members.kpi.never')}
          value={active?.filter((m) => m.lastSeenAt === null).length}
          hint={t('members.kpi.neverHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={UserX}
          label={t('members.kpi.inactive')}
          value={all && active ? all.length - active.length : undefined}
          hint={t('members.kpi.inactiveHint')}
          loading={query.loading}
        />
      </StatGrid>

      <PendingChangesNotice changes={pending.data} />

      <Toolbar
        actions={
          all && (
            <ToolbarCount>
              {t('members.count', { shown: filtered.length, total: all.length })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={search}
          onValueChange={setSearch}
          placeholder={t('members.search')}
          disabled={!all?.length}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={6}
        isEmpty={(members) => members.length === 0}
        empty={<EmptyState bordered icon={<Users />} title={t('members.empty')} />}
      >
        {() => (
          <DataTable
            fill
            caption={t('nav.members')}
            columns={columns}
            rows={filtered}
            rowKey={(m) => m.id}
            onRowClick={setViewing}
            rowLabel={(m) => t('members.details.open', { name: m.login })}
            empty={<EmptyState kind="filtered" onResetFilter={resetFilters} />}
          />
        )}
      </QueryView>

      <MemberSheet member={viewing} now={now} onClose={() => setViewing(undefined)} />
      {creating && (
        <CreateMemberDialog
          allowOwner={isOwner}
          onClose={(created) => {
            setCreating(false);
            if (created) query.reload();
          }}
        />
      )}
      {editing && (
        <EditMemberDialog
          member={editing}
          allowOwner={isOwner}
          isSelf={editing.id === me.member.id}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) reloadAll();
          }}
        />
      )}
      {resetting && (
        <ResetCredentialsDialog
          member={resetting}
          onClose={(sent) => {
            setResetting(undefined);
            if (sent) reloadAll();
          }}
        />
      )}
      <ConfirmDialog
        open={offboarding !== undefined}
        onOpenChange={(open) => !open && setOffboarding(undefined)}
        title={t('members.offboard.title', { name: offboarding?.displayName ?? '' })}
        confirmLabel={t('members.offboard.confirm')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = offboarding;
          if (!target) return;
          void action
            .gated(
              () => api.patchMember(target.id, { displayName: null, role: null, active: false }),
              t('members.offboard.done', { name: target.login }),
            )
            .then((result) => {
              if (result !== 'failed') {
                setOffboarding(undefined);
                reloadAll();
              }
            });
        }}
      >
        <p>{t('members.offboard.lead', { email: offboarding?.email ?? '' })}</p>
        <ul className="list-disc pl-5">
          <li>{t('members.offboard.effect.sessions')}</li>
          <li>{t('members.offboard.effect.devices')}</li>
          <li>{t('members.offboard.effect.certificates')}</li>
          <li>{t('members.offboard.effect.open')}</li>
        </ul>
        <p>{t('members.offboard.reversible')}</p>
      </ConfirmDialog>
    </Page>
  );
}

function CreateMemberDialog({
  allowOwner,
  onClose,
}: {
  allowOwner: boolean;
  onClose: (created: boolean) => void;
}) {
  const api = useApi();
  const meta = useMeta();
  const action = useAction({ inlineError: true });
  const [login, setLogin] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<Role>('member');
  // With SSO the usual path is an invite: the member signs in through the IdP.
  const [local, setLocal] = useState(!meta.oidcEnabled);
  const [password, setPassword] = useState('');
  const [tried, setTried] = useState(false);

  const errors = {
    login: LOGIN_RE.test(login) ? undefined : t('members.form.loginInvalid'),
    email: EMAIL_RE.test(email.trim()) ? undefined : t('members.form.emailInvalid'),
    password:
      !local || password.length >= INITIAL_PASSWORD_MIN
        ? undefined
        : t('members.form.passwordShort'),
  };
  const valid = !errors.login && !errors.email && !errors.password;

  const submit = () => {
    setTried(true);
    if (!valid) return;
    void action
      .run(
        () =>
          api.createMember({
            login,
            email: email.trim(),
            displayName: displayName.trim() || login,
            role,
            initialPassword: local ? password : null,
          }),
        t('members.created', { name: login }),
      )
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('members.add')}
      description={t('members.form.description')}
      submitLabel={local ? t('members.form.create') : t('members.form.invite')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
      size="lg"
    >
      <FormGrid>
        <Field
          label={t('members.form.login')}
          hint={t('members.form.loginHint', { space: meta.space })}
          error={tried ? errors.login : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={login}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className="font-mono"
              onChange={(e) => setLogin(e.target.value.toLowerCase())}
            />
          )}
        </Field>
        <Field label={t('members.form.displayName')}>
          {({ id }) => (
            <Input id={id} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          )}
        </Field>
        <Field
          label={t('members.col.email')}
          error={tried ? errors.email : undefined}
          className="col-span-full"
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              type="email"
              value={email}
              autoComplete="off"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        <Field label={t('members.col.role')} hint={t(`role.${role}.hint` as MessageKey)}>
          {({ id }) => (
            <RoleSelect id={id} value={role} onChange={setRole} allowOwner={allowOwner} />
          )}
        </Field>
        <Field
          label={t('members.form.account')}
          hint={local ? t('members.form.account.localHint') : t('members.form.account.ssoHint')}
        >
          {({ id }) => (
            <Select value={local ? 'local' : 'sso'} onValueChange={(v) => setLocal(v === 'local')}>
              <SelectTrigger id={id}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sso">{t('members.form.account.sso')}</SelectItem>
                <SelectItem value="local">{t('members.form.account.local')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
        {local && (
          <Field
            label={t('members.form.password')}
            hint={t('members.form.passwordHint')}
            error={tried ? errors.password : undefined}
            className="col-span-full"
          >
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                type="password"
                value={password}
                autoComplete="new-password"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
        )}
      </FormGrid>
    </FormDialog>
  );
}

/**
 * Since phase 2 the two factors are reset separately: a new initial password
 * keeps the authenticator, «reset the second factor» keeps the password the
 * administrator does not know. Both at once (or one within a day of the
 * other) is a full reset: loud, and with four-eyes on it waits for a second
 * administrator, as does any reset of an admin or owner.
 */
function ResetCredentialsDialog({
  member,
  onClose,
}: {
  member: Member;
  onClose: (sent: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [newPassword, setNewPassword] = useState(true);
  const [password, setPassword] = useState('');
  const [resetTotp, setResetTotp] = useState(false);
  const [tried, setTried] = useState(false);
  const error =
    newPassword && password.length < INITIAL_PASSWORD_MIN
      ? t('members.form.passwordShort')
      : undefined;
  const nothing = !newPassword && !resetTotp;
  const full = newPassword && resetTotp;

  const submit = () => {
    setTried(true);
    if (error || nothing) return;
    void action
      .gated(
        () =>
          api.resetMemberCredentials(member.id, {
            initialPassword: newPassword ? password : '',
            resetTotp,
          }),
        t('members.reset.done', { name: member.login }),
      )
      .then((result) => result !== 'failed' && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('members.reset.title', { name: member.displayName })}
      description={t('members.reset.description')}
      submitLabel={t('members.reset.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error ?? (tried && nothing ? t('members.reset.nothing') : undefined)}
      onSubmit={submit}
    >
      <CheckLine id="reset-password" checked={newPassword} onChange={setNewPassword}>
        {t('members.reset.password')}
      </CheckLine>
      {newPassword && (
        <Field
          label={t('members.form.password')}
          hint={t('members.form.passwordHint')}
          error={tried ? error : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              type="password"
              value={password}
              autoFocus
              autoComplete="new-password"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
      )}
      <CheckLine id="reset-totp" checked={resetTotp} onChange={setResetTotp}>
        {t('members.reset.totp')}
      </CheckLine>
      <p className="text-xs leading-4 text-muted-foreground">{t('members.reset.sessions')}</p>
      {full && (
        <Alert role="note" variant="destructive">
          <AlertDescription>{t('members.reset.full')}</AlertDescription>
        </Alert>
      )}
      {privileged(member.role) && (
        <p className="text-xs leading-4 text-muted-foreground">
          {t('members.reset.adminFourEyes')}
        </p>
      )}
    </FormDialog>
  );
}

function CheckLine({
  id,
  checked,
  onChange,
  children,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-6 items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <label htmlFor={id} className="text-sm leading-5">
        {children}
      </label>
    </div>
  );
}

function EditMemberDialog({
  member,
  allowOwner,
  isSelf,
  onClose,
}: {
  member: Member;
  allowOwner: boolean;
  isSelf: boolean;
  onClose: (saved: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [displayName, setDisplayName] = useState(member.displayName);
  const [role, setRole] = useState<Role>(member.role);

  const submit = () => {
    const nameChanged = displayName.trim() !== member.displayName && displayName.trim() !== '';
    const roleChanged = role !== member.role;
    if (!nameChanged && !roleChanged) {
      onClose(false);
      return;
    }
    const saved = t('members.saved', { name: member.login });
    // With four-eyes on, a role change to admin/owner must travel alone (the
    // server answers 400 otherwise): the name goes first, then the role.
    const splitRole = roleChanged && privileged(role) && nameChanged;
    void (async () => {
      if (splitRole) {
        const ok = await action.run(() =>
          api.patchMember(member.id, { displayName: displayName.trim(), role: null, active: null }),
        );
        if (!ok) return;
      }
      const result = await action.gated(
        () =>
          api.patchMember(member.id, {
            displayName: nameChanged && !splitRole ? displayName.trim() : null,
            role: roleChanged ? role : null,
            active: null,
          }),
        saved,
      );
      if (result !== 'failed') onClose(true);
      else if (splitRole) onClose(true);
    })();
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('members.edit', { name: member.login })}
      submitLabel={t('common.save')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <Field label={t('members.form.displayName')}>
        {({ id }) => (
          <Input id={id} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        )}
      </Field>
      <Field
        label={t('members.col.role')}
        hint={
          isSelf && role !== member.role
            ? t('members.form.roleSelfWarning')
            : t(`role.${role}.hint` as MessageKey)
        }
      >
        {({ id }) => <RoleSelect id={id} value={role} onChange={setRole} allowOwner={allowOwner} />}
      </Field>
      {role !== member.role && privileged(role) && (
        <p className="text-xs leading-4 text-muted-foreground">{t('members.form.roleFourEyes')}</p>
      )}
    </FormDialog>
  );
}

function StatusBadge({ active }: { active: boolean }) {
  return active ? (
    <Badge variant="success">{t('members.status.active')}</Badge>
  ) : (
    <Badge variant="secondary">{t('members.status.inactive')}</Badge>
  );
}

/** Everything the table has no room for: the whole list of IdP groups, dates, the id. */
function MemberSheet({
  member,
  now,
  onClose,
}: {
  member: Member | undefined;
  now: number;
  onClose: () => void;
}) {
  return (
    <Dialog open={member !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        {member && (
          <>
            <DialogHeader>
              <DialogTitle>{member.displayName}</DialogTitle>
              <DialogDescription
                className="truncate font-mono text-mono"
                onMouseEnter={titleIfTruncated}
              >
                {member.email}
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <DetailsList
                layout="rows"
                items={[
                  { label: t('members.form.login'), value: member.login, mono: true },
                  { label: t('members.col.role'), value: <RoleBadge role={member.role} /> },
                  {
                    label: t('members.col.status'),
                    value: <StatusBadge active={member.active} />,
                  },
                  {
                    label: t('members.col.idpGroups'),
                    value: member.idpGroups.length ? (
                      <span className="flex flex-wrap gap-1">
                        {member.idpGroups.map((g) => (
                          <Badge key={g} variant="outline">
                            {g}
                          </Badge>
                        ))}
                      </span>
                    ) : (
                      <span className="text-subtle-foreground">—</span>
                    ),
                  },
                  {
                    label: t('members.col.lastSeen'),
                    value: (
                      <time title={formatTime(member.lastSeenAt)}>
                        {formatAgo(member.lastSeenAt, now)}
                      </time>
                    ),
                  },
                  { label: t('members.details.created'), value: formatTime(member.createdAt) },
                  { label: t('members.details.id'), value: member.id, mono: true },
                ]}
              />
            </DialogBody>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
