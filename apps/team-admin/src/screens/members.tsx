import { useMemo, useState } from 'react';
import { KeyRound, Pencil, UserMinus, UserPlus, UserRoundCheck } from 'lucide-react';
import type { Member, Role } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe, useMeta } from '../app/session';
import { RoleBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'auditor'];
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
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Member>();
  const [offboarding, setOffboarding] = useState<Member>();
  const [resetting, setResetting] = useState<Member>();
  const action = useAction();
  const now = nowUnix();
  const isOwner = me.member.role === 'owner';

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = query.data ?? [];
    if (!q) return list;
    return list.filter((m) =>
      [m.login, m.email, m.displayName, ...m.idpGroups].some((v) => v.toLowerCase().includes(q)),
    );
  }, [query.data, search]);

  const columns: Column<Member>[] = [
    {
      id: 'name',
      header: t('members.col.name'),
      cell: (m) => (
        <div className="min-w-0">
          <p className="truncate font-medium">
            {m.displayName}
            {m.id === me.member.id && (
              <span className="ml-2 text-caption font-normal text-muted-foreground">
                {t('members.you')}
              </span>
            )}
          </p>
          <p className="truncate font-mono text-mono text-muted-foreground">{m.login}</p>
        </div>
      ),
    },
    { id: 'email', header: t('members.col.email'), cell: (m) => m.email },
    { id: 'role', header: t('members.col.role'), cell: (m) => <RoleBadge role={m.role} /> },
    {
      id: 'status',
      header: t('members.col.status'),
      cell: (m) =>
        m.active ? (
          <Badge variant="success">{t('members.status.active')}</Badge>
        ) : (
          <Badge variant="secondary">{t('members.status.inactive')}</Badge>
        ),
    },
    {
      id: 'groups',
      header: t('members.col.idpGroups'),
      cell: (m) =>
        m.idpGroups.length ? (
          <span className="flex flex-wrap gap-1">
            {m.idpGroups.map((g) => (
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
      id: 'seen',
      header: t('members.col.lastSeen'),
      cell: (m) => <time title={formatTime(m.lastSeenAt)}>{formatAgo(m.lastSeenAt, now)}</time>,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      actions: true,
      cell: (m) => {
        // The server answers 403 to an admin who touches an owner or another admin.
        const ownerLocked = privileged(m.role) && !isOwner;
        return (
          <>
            {meta.localLoginEnabled && m.active && (
              <IconButton
                label={t('members.reset.action', { name: m.login })}
                icon={<KeyRound />}
                disabled={ownerLocked}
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
                    .run(
                      () => api.patchMember(m.id, { displayName: null, role: null, active: true }),
                      t('members.reactivated', { name: m.login }),
                    )
                    .then((ok) => ok && query.reload())
                }
              />
            )}
          </>
        );
      },
    },
  ];

  return (
    <Page
      title={t('nav.members')}
      subtitle={t('members.subtitle')}
      actions={
        <>
          <SearchInput value={search} onValueChange={setSearch} className="w-56" />
          <Button onClick={() => setCreating(true)}>
            <UserPlus aria-hidden />
            {t('members.add')}
          </Button>
        </>
      }
    >
      <QueryView
        query={query}
        isEmpty={() => filtered.length === 0}
        empty={
          search ? (
            <EmptyState kind="filtered" bordered fill={false} onResetFilter={() => setSearch('')} />
          ) : (
            <EmptyState bordered fill={false} title={t('members.empty')} />
          )
        }
      >
        {() => (
          <DataTable
            caption={t('nav.members')}
            columns={columns}
            rows={filtered}
            rowKey={(m) => m.id}
          />
        )}
      </QueryView>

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
            if (saved) query.reload();
          }}
        />
      )}
      {resetting && (
        <ResetCredentialsDialog member={resetting} onClose={() => setResetting(undefined)} />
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
            .run(
              () => api.patchMember(target.id, { displayName: null, role: null, active: false }),
              t('members.offboard.done', { name: target.login }),
            )
            .then((ok) => {
              if (ok) {
                setOffboarding(undefined);
                query.reload();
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
    >
      <div className="grid grid-cols-2 gap-3">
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
      </div>
      <Field label={t('members.col.email')} error={tried ? errors.email : undefined}>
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
        {({ id }) => <RoleSelect id={id} value={role} onChange={setRole} allowOwner={allowOwner} />}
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
    </FormDialog>
  );
}

function ResetCredentialsDialog({ member, onClose }: { member: Member; onClose: () => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [password, setPassword] = useState('');
  const [tried, setTried] = useState(false);
  const error =
    password.length >= INITIAL_PASSWORD_MIN ? undefined : t('members.form.passwordShort');

  const submit = () => {
    setTried(true);
    if (error) return;
    void action
      .run(
        () => api.resetMemberCredentials(member.id, { initialPassword: password }),
        t('members.reset.done', { name: member.login }),
      )
      .then((ok) => ok && onClose());
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('members.reset.title', { name: member.displayName })}
      description={t('members.reset.description')}
      submitLabel={t('members.reset.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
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
    </FormDialog>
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
    void action
      .run(
        () =>
          api.patchMember(member.id, {
            displayName: nameChanged ? displayName.trim() : null,
            role: roleChanged ? role : null,
            active: null,
          }),
        t('members.saved', { name: member.login }),
      )
      .then((ok) => ok && onClose(true));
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
    </FormDialog>
  );
}
