import { useMemo, useState } from 'react';
import {
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  GroupEntry,
  LastLogin,
  LoginSession,
  NewUser,
  UserAccount,
  UserAction,
  UsersOverview,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { Panel, PanelLayout, PanelSection } from '../../../shared/ui/panel';
import { PanelGrid } from '../../../shared/ui/panel-grid';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { TextSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { Textarea } from '../../../shared/ui/textarea';
import { ToolbarSpacer } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { sysadminApi } from './api';
import {
  ADMIN_GROUPS,
  Detail,
  ErrorPanel,
  Notice,
  SudoControl,
  Toolbar,
  adminGroupsOf,
  runAction,
  useRemote,
  useServer,
} from './common';
import { PermissionsView } from './PermissionsView';
// ── s7a: links ──
import { useIntent } from '../links/links';
// ── end s7a ──

type Tab = 'users' | 'groups' | 'sessions' | 'perms';

/**
 * The overview before the first answer: the tabs draw their real toolbars and table
 * headers over it, the tables show skeleton rows (`loading`) — no layout jump later.
 */
const NO_OVERVIEW: UsersOverview = {
  users: [],
  groups: [],
  shells: [],
  sessions: [],
  lastLogins: [],
  lastAvailable: true,
  uidMin: 1000,
  passwordKnown: false,
  truncated: false,
};
/** Which accounts the list shows (system: UID below `UID_MIN`). */
type Kind = 'regular' | 'system' | 'all';

/**
 * Users & permissions (ТЗ §16, §31): accounts and groups with their ids, homes,
 * shells and memberships, who is logged in, SSH authorized keys, and file
 * permissions with the RWX matrix and the ACL editor. Changes need root (the
 * login user or sudo) and go through the engine's confirmation.
 */
export default function UsersSection({ sessionId, tabId }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('users');
  // ── s7a: links ── a path («Права…» in «Файлы») or a user to show
  const [seed, setSeed] = useState<{ n: number; path?: string; user?: string }>({ n: 0 });
  useIntent(tabId, 'users', (i) => {
    if (i.path) {
      setSeed((s) => ({ n: s.n + 1, path: i.path }));
      setTab('perms');
    } else if (i.user) {
      setSeed((s) => ({ n: s.n + 1, user: i.user }));
      setTab('users');
    }
  });
  // ── end s7a ──
  const { caps, sudo, sudoKey, asRoot } = useServer(sessionId);
  const data = useRemote(caps ? `${sessionId}|${sudoKey}` : null, () =>
    sysadminApi.users(sessionId, sudo),
  );
  const ov = data.data;
  const view = ov ?? NO_OVERVIEW;
  const act = async (action: UserAction, done: string) => {
    const r = await runAction((c) => sysadminApi.userAction(sessionId, action, sudo, c), done);
    if (r !== null) void data.reload();
    return r !== null;
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.users')}>
        <SegmentedTabs<Tab>
          compact
          aria-label={t('section.users')}
          value={tab}
          onChange={setTab}
          items={[
            { value: 'users', label: t('users.tab.users'), count: ov?.users.length },
            { value: 'groups', label: t('users.tab.groups'), count: ov?.groups.length },
            { value: 'sessions', label: t('users.tab.sessions'), count: ov?.sessions.length },
            { value: 'perms', label: t('users.tab.perms') },
          ]}
        />
        <ToolbarSpacer />
        <SudoControl sessionId={sessionId} />
        {tab !== 'perms' && (
          <IconButton
            label={t('sa.refresh')}
            icon={<RefreshCw />}
            busy={data.status === 'loading'}
            onClick={() => void data.reload()}
          />
        )}
      </Toolbar>
      <PanelLayout>
        {tab === 'perms' ? (
          <PermissionsView key={seed.n} sessionId={sessionId} initialPath={seed.path} />
        ) : data.status === 'error' && !ov ? (
          <Panel className="flex-1">
            <ErrorPanel error={data.error} onRetry={() => void data.reload()} />
          </Panel>
        ) : (
          <>
            {ov && data.status === 'error' && (
              <ErrorPanel variant="inline" error={data.error} onRetry={() => void data.reload()} />
            )}
            {ov?.truncated && (
              <Notice tone="warn" className="shrink-0">
                {t('sa.truncated')}
              </Notice>
            )}
            {ov && !asRoot && tab !== 'sessions' && (
              <Notice className="shrink-0">{t('ui3.security.users.needRoot')}</Notice>
            )}
            {tab === 'users' && (
              <UsersTab
                // Remounted once the overview arrives: the link's user is picked from it.
                key={`${seed.n}|${ov ? 1 : 0}`}
                sessionId={sessionId}
                ov={view}
                loading={!ov}
                act={act}
                canAdmin={asRoot}
                initialUser={seed.user}
              />
            )}
            {tab === 'groups' && <GroupsTab ov={view} loading={!ov} act={act} canAdmin={asRoot} />}
            {tab === 'sessions' && <SessionsTab ov={view} loading={!ov} />}
          </>
        )}
      </PanelLayout>
    </div>
  );
}

type Act = (action: UserAction, done: string) => Promise<boolean>;

// ---- users -----------------------------------------------------------------------------

/** Account state as a status with words: login allowed, password locked, no login shell. */
export function userStatus(u: UserAccount): { status: Status; text: string } {
  const parts = [u.canLogin ? t('users.canLogin') : t('users.noLogin')];
  if (u.password) parts.push(t(`users.pw.${u.password}`));
  const text = parts.join(' · ');
  if (!u.canLogin) return { status: 'stopped', text };
  if (u.password === 'locked') return { status: 'warning', text };
  if (u.password === 'empty') return { status: 'error', text };
  return { status: 'ok', text };
}

/** Supplementary groups as chips; admin groups first, marked (the full list in the tooltip). */
function GroupChips({
  groups,
  markAdmin = true,
}: {
  groups: readonly string[];
  /** Groups: admin ones first and marked. Off for lists of user names. */
  markAdmin?: boolean;
}) {
  if (groups.length === 0) return <span className="text-subtle-foreground">—</span>;
  const admin = markAdmin ? groups.filter((g) => ADMIN_GROUPS.includes(g)) : [];
  const rest = markAdmin ? groups.filter((g) => !ADMIN_GROUPS.includes(g)) : groups;
  return (
    <span className="flex min-w-0 items-center gap-1 overflow-hidden">
      {admin.map((g) => (
        <Badge key={g} variant="info" className="shrink-0">
          <ShieldCheck aria-hidden className="size-(--icon-sm)" />
          {g}
        </Badge>
      ))}
      {rest.map((g) => (
        <Badge key={g} variant="secondary" className="shrink-0">
          {g}
        </Badge>
      ))}
    </span>
  );
}

/** The empty table body: no accounts at all, or none match the filter (with a reset). */
function NothingHere({ filtered, onReset }: { filtered: boolean; onReset: () => void }) {
  return filtered ? (
    <EmptyState
      icon={<Users />}
      title={t('ui4.admin.noMatch')}
      action={
        <Button variant="secondary" onClick={onReset}>
          {t('ui4.admin.resetFilter')}
        </Button>
      }
    />
  ) : (
    <EmptyState icon={<Users />} title={t('ui4.admin.noData')} />
  );
}

function KindBadge({ system }: { system: boolean }) {
  return (
    <Badge variant={system ? 'secondary' : 'outline'}>
      {system ? t('ui3.security.users.kind.system') : t('ui3.security.users.kind.regular')}
    </Badge>
  );
}

function UsersTab({
  sessionId,
  ov,
  loading,
  act,
  canAdmin,
  // ── s7a: links ──
  initialUser,
  // ── end s7a ──
}: {
  sessionId: string;
  ov: UsersOverview;
  /** The first load: the table draws skeleton rows. */
  loading: boolean;
  act: Act;
  /** Root or sudo: account changes are possible at all. */
  canAdmin: boolean;
  // ── s7a: links ──
  /** A user a link asked for (a system account is shown too). */
  initialUser?: string;
  // ── end s7a ──
}) {
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState<Kind>(
    initialUser && ov.users.find((u) => u.name === initialUser)?.system ? 'all' : 'regular',
  );
  const [selected, setSelected] = useState<string | null>(
    initialUser && ov.users.some((u) => u.name === initialUser) ? initialUser : null,
  );
  const [dialog, setDialog] = useState<null | 'create' | 'edit' | 'password' | 'delete'>(null);
  const uidMin = ov.uidMin;
  const columns = useMemo<DataTableColumn<UserAccount>[]>(
    () => [
      {
        id: 'name',
        header: t('users.col.name'),
        width: 150,
        grow: true,
        maxWidth: 280,
        pinned: true,
        selectable: true,
        cell: (u) => u.name,
        sortValue: (u) => u.name,
        filterValue: (u) => `${u.name} ${u.gecos}`,
        cellTitle: (u) => (u.gecos ? `${u.name} — ${u.gecos}` : u.name),
      },
      {
        id: 'uid',
        header: 'UID',
        width: 72,
        align: 'end',
        cell: (u) => u.uid,
        sortValue: (u) => u.uid,
      },
      {
        id: 'kind',
        header: t('ui3.security.users.col.kind'),
        width: 104,
        cell: (u) => <KindBadge system={u.system} />,
        cellTitle: () => t('ui3.security.users.kindHint', { min: uidMin }),
        sortValue: (u) => (u.system ? 0 : 1),
      },
      {
        id: 'group',
        header: t('users.col.group'),
        width: 120,
        cell: (u) => u.group ?? u.gid,
        sortValue: (u) => u.group ?? String(u.gid),
      },
      {
        id: 'groups',
        header: t('users.col.groups'),
        width: 200,
        grow: 0.5,
        maxWidth: 360,
        cell: (u) => <GroupChips groups={u.groups} />,
        cellTitle: (u) => u.groups.join(', ') || undefined,
        sortValue: (u) => u.groups.length,
        filterValue: (u) => u.groups.join(' '),
      },
      {
        id: 'home',
        header: t('users.col.home'),
        width: 180,
        grow: 0.5,
        maxWidth: 280,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (u) => u.home,
        sortValue: (u) => u.home,
      },
      {
        id: 'shell',
        header: t('users.col.shell'),
        width: 140,
        maxWidth: 220,
        optional: true,
        className: 'font-mono text-mono',
        cell: (u) => u.shell,
        sortValue: (u) => u.shell,
      },
      {
        id: 'state',
        header: t('users.col.state'),
        width: 180,
        optional: true,
        cell: (u) => {
          const s = userStatus(u);
          return <StatusIndicator status={s.status} label={s.text} />;
        },
        sortValue: (u) => userStatus(u).text,
      },
    ],
    [uidMin],
  );
  const counts = useMemo(() => {
    const system = ov.users.filter((u) => u.system).length;
    return { system, regular: ov.users.length - system, all: ov.users.length };
  }, [ov.users]);
  const rows = useMemo(
    () => ov.users.filter((u) => kind === 'all' || (kind === 'system' ? u.system : !u.system)),
    [ov.users, kind],
  );
  const user = ov.users.find((u) => u.name === selected) ?? null;
  const table = (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('users.tab.users')} bordered={false}>
          <SearchInput
            value={filter}
            onValueChange={setFilter}
            placeholder={t('sa.filter')}
            className="w-56 shrink-0"
          />
          <SegmentedTabs<Kind>
            compact
            aria-label={t('ui3.security.users.kindFilter')}
            value={kind}
            onChange={setKind}
            items={[
              {
                value: 'regular',
                label: t('ui3.security.users.kind.regularMany'),
                count: loading ? undefined : counts.regular,
              },
              {
                value: 'system',
                label: t('ui3.security.users.kind.systemMany'),
                count: loading ? undefined : counts.system,
              },
              {
                value: 'all',
                label: t('ui3.security.users.kind.all'),
                count: loading ? undefined : counts.all,
              },
            ]}
          />
          <ToolbarSpacer />
          <Button
            variant="primary"
            icon={<UserPlus size={16} />}
            disabled={!canAdmin || loading}
            title={canAdmin ? undefined : t('ui3.security.users.needRoot')}
            onClick={() => setDialog('create')}
          >
            {t('users.create')}
          </Button>
        </Toolbar>
      }
    >
      <DataTable
        className="min-h-0 flex-1"
        label={t('users.tab.users')}
        tableId="sysadmin-users"
        rows={rows}
        columns={columns}
        getRowId={(u) => u.name}
        filterText={filter}
        loading={loading}
        selected={selected ? [selected] : []}
        onSelectionChange={(s) => setSelected(s[0] ?? null)}
        typeahead={(u) => u.name}
        empty={
          <NothingHere
            filtered={filter !== '' || kind !== 'all'}
            onReset={() => {
              setFilter('');
              setKind('all');
            }}
          />
        }
      />
    </Panel>
  );
  return (
    <>
      {/* The details follow the selection: no user selected — no details pane. */}
      <DetailsSplit
        direction="horizontal"
        id="sysadmin-users-details"
        defaultSize={360}
        minSize={280}
        maxSize={560}
        minOtherSize={360}
        details={
          user && (
            <UserDetails
              sessionId={sessionId}
              user={user}
              uidMin={uidMin}
              canAdmin={canAdmin}
              act={act}
              onDialog={setDialog}
              onClose={() => setSelected(null)}
            />
          )
        }
      >
        {table}
      </DetailsSplit>
      {dialog === 'create' && <UserForm ov={ov} onClose={() => setDialog(null)} act={act} />}
      {dialog === 'edit' && user && (
        <UserForm ov={ov} user={user} onClose={() => setDialog(null)} act={act} />
      )}
      {dialog === 'password' && user && (
        <PasswordDialog name={user.name} onClose={() => setDialog(null)} act={act} />
      )}
      {dialog === 'delete' && user && (
        <DeleteUserDialog
          name={user.name}
          onClose={() => setDialog(null)}
          act={async (a, d) => {
            const ok = await act(a, d);
            if (ok) setSelected(null);
            return ok;
          }}
        />
      )}
    </>
  );
}

/**
 * Admin-group membership as a fact (ТЗ §31): «входит в группу sudo», with a
 * note that real rights come from sudoers — no verdict on what the user can do.
 */
function AdminFacts({ user }: { user: UserAccount }) {
  const admin = adminGroupsOf(user);
  if (admin.length === 0 && user.uid !== 0) return null;
  return (
    <PanelSection title={t('ui3.security.users.adminTitle')}>
      <ul className="flex flex-col gap-1 text-body">
        {user.uid === 0 && (
          <li className="flex items-center gap-2">
            <ShieldCheck aria-hidden className="size-(--icon) shrink-0 text-info" />
            {t('ui3.security.users.uidZero')}
          </li>
        )}
        {admin.map((g) => (
          <li key={g} className="flex items-center gap-2">
            <ShieldCheck aria-hidden className="size-(--icon) shrink-0 text-info" />
            {t('ui3.security.users.inGroup', { group: g })}
          </li>
        ))}
      </ul>
      <p className="text-caption text-muted-foreground">{t('ui3.security.users.adminNote')}</p>
    </PanelSection>
  );
}

function UserDetails({
  sessionId,
  user,
  uidMin,
  canAdmin,
  act,
  onDialog,
  onClose,
}: {
  sessionId: string;
  user: UserAccount;
  uidMin: number;
  canAdmin: boolean;
  act: Act;
  onDialog: (d: 'edit' | 'password' | 'delete') => void;
  onClose: () => void;
}) {
  const s = userStatus(user);
  const denied = canAdmin ? undefined : t('ui3.security.users.needRoot');
  return (
    <Panel
      className="flex-1"
      aria-label={user.name}
      title={user.name}
      description={<KindBadge system={user.system} />}
      actions={<IconButton label={t('sa.close')} icon={<X />} onClick={onClose} />}
      padded
      scroll
      bodyClassName="gap-3"
    >
      <StatusIndicator status={s.status} label={s.text} />
      <dl className="flex flex-col gap-1">
        <Detail k={t('users.col.fullName')}>{user.gecos || '—'}</Detail>
        <Detail k="UID / GID">
          <span className="tabular-nums">{`${user.uid} / ${user.gid}`}</span>
          <span className="ml-2 text-caption text-muted-foreground">
            {t('ui3.security.users.kindHint', { min: uidMin })}
          </span>
        </Detail>
        <Detail k={t('users.col.group')}>{user.group ?? '—'}</Detail>
        <Detail k={t('users.col.home')}>
          <span className="font-mono text-mono">{user.home}</span>
        </Detail>
        <Detail k={t('users.col.shell')}>
          <span className="font-mono text-mono">{user.shell}</span>
        </Detail>
        <Detail k={t('users.col.groups')}>
          {user.groups.length ? (
            <span className="flex flex-wrap gap-1">
              {user.groups.map((g) => (
                <Badge key={g} variant={ADMIN_GROUPS.includes(g) ? 'info' : 'secondary'}>
                  {g}
                </Badge>
              ))}
            </span>
          ) : (
            '—'
          )}
        </Detail>
      </dl>
      <AdminFacts user={user} />
      <div className="flex flex-wrap gap-2">
        <Button
          icon={<Pencil size={16} />}
          disabled={!canAdmin}
          title={denied}
          onClick={() => onDialog('edit')}
        >
          {t('users.edit')}
        </Button>
        <Button
          icon={<KeyRound size={16} />}
          disabled={!canAdmin}
          title={denied}
          onClick={() => onDialog('password')}
        >
          {t('users.password')}
        </Button>
        {user.password === 'locked' ? (
          <Button
            icon={<Unlock size={16} />}
            disabled={!canAdmin}
            title={denied}
            onClick={() => void act({ op: 'unlock', name: user.name }, t('users.unlocked'))}
          >
            {t('users.unlock')}
          </Button>
        ) : (
          <Button
            variant="danger"
            icon={<Lock size={16} />}
            disabled={!canAdmin}
            title={denied}
            onClick={() => void act({ op: 'lock', name: user.name }, t('users.locked'))}
          >
            {t('users.lock')}
          </Button>
        )}
        <Button
          variant="danger"
          icon={<Trash2 size={16} />}
          disabled={!canAdmin}
          title={denied}
          onClick={() => onDialog('delete')}
        >
          {t('users.delete')}
        </Button>
      </div>
      <KeysPanel sessionId={sessionId} user={user} />
    </Panel>
  );
}

function splitList(v: string): string[] {
  return v
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function UserForm({
  ov,
  user,
  onClose,
  act,
}: {
  ov: UsersOverview;
  user?: UserAccount;
  onClose: () => void;
  act: Act;
}) {
  const [name, setName] = useState(user?.name ?? '');
  const [gecos, setGecos] = useState(user?.gecos ?? '');
  const [shell, setShell] = useState(
    user?.shell ?? ov.shells.find((s) => s.endsWith('/bash')) ?? '',
  );
  const [home, setHome] = useState(user?.home ?? '');
  const [moveHome, setMoveHome] = useState(false);
  const [primary, setPrimary] = useState(user?.group ?? '');
  const [groups, setGroups] = useState(user?.groups.join(', ') ?? '');
  const [uid, setUid] = useState('');
  const [createHome, setCreateHome] = useState(true);
  const [system, setSystem] = useState(false);
  const [busy, setBusy] = useState(false);
  const shells = [...new Set([...ov.shells, '/usr/sbin/nologin', ...(user ? [user.shell] : [])])];
  const submit = async () => {
    setBusy(true);
    let ok: boolean;
    if (user) {
      const want = splitList(groups);
      ok = await act(
        {
          op: 'modify',
          name: user.name,
          gecos: gecos !== user.gecos ? gecos : null,
          shell: shell !== user.shell ? shell : null,
          home: home !== user.home ? home : null,
          moveHome,
          primaryGroup: primary && primary !== user.group ? primary : null,
          addGroups: want.filter((g) => !user.groups.includes(g)),
          removeGroups: user.groups.filter((g) => !want.includes(g)),
        },
        t('users.saved'),
      );
    } else {
      const u: NewUser = {
        name: name.trim(),
        uid: uid ? Number(uid) : null,
        primaryGroup: primary || null,
        groups: splitList(groups),
        gecos,
        home: home || null,
        shell: shell || null,
        createHome,
        system,
      };
      ok = await act({ op: 'create', ...u }, t('users.created'));
    }
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog
      open
      width={520}
      title={user ? t('users.editTitle', { name: user.name }) : t('users.createTitle')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: user ? t('sa.save') : t('users.create'),
            busy,
            disabled: !user && !name.trim(),
            onClick: () => void submit(),
          }}
          cancel={onClose}
        />
      }
    >
      <div className="grid grid-cols-2 gap-3">
        {!user && (
          <Field label={t('users.col.name')}>
            {(id) => (
              <TextInput
                id={id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
              />
            )}
          </Field>
        )}
        {!user && (
          <Field label="UID" hint={t('users.uidHint')}>
            {(id) => (
              <TextInput
                id={id}
                inputMode="numeric"
                value={uid}
                onChange={(e) => setUid(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </Field>
        )}
        <Field label={t('users.col.fullName')} className="col-span-2">
          {(id) => <TextInput id={id} value={gecos} onChange={(e) => setGecos(e.target.value)} />}
        </Field>
        <Field label={t('users.col.shell')}>
          {(id) => (
            <Choice
              id={id}
              value={shell}
              onChange={setShell}
              options={shells.map((s) => ({ value: s, label: s }))}
            />
          )}
        </Field>
        <Field label={t('users.col.group')} hint={user ? undefined : t('users.primaryHint')}>
          {(id) => (
            <Choice
              id={id}
              value={primary}
              onChange={setPrimary}
              options={[
                { value: '', label: t('users.defaultGroup') },
                ...ov.groups.map((g) => ({ value: g.name, label: g.name })),
              ]}
            />
          )}
        </Field>
        <Field
          label={t('users.col.home')}
          className="col-span-2"
          hint={user ? undefined : t('users.homeHint')}
        >
          {(id) => <TextInput id={id} value={home} onChange={(e) => setHome(e.target.value)} />}
        </Field>
        <Field label={t('users.col.groups')} className="col-span-2" hint={t('users.groupsHint')}>
          {(id) => <TextInput id={id} value={groups} onChange={(e) => setGroups(e.target.value)} />}
        </Field>
        {user ? (
          <label className="col-span-2 flex items-center gap-2 text-body">
            <Checkbox checked={moveHome} onCheckedChange={(v) => setMoveHome(v === true)} />
            {t('users.moveHome')}
          </label>
        ) : (
          <>
            <label className="flex items-center gap-2 text-body">
              <Checkbox checked={createHome} onCheckedChange={(v) => setCreateHome(v === true)} />
              {t('users.createHome')}
            </label>
            <label className="flex items-center gap-2 text-body">
              <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} />
              {t('users.systemAccount')}
            </label>
          </>
        )}
      </div>
    </Dialog>
  );
}

function PasswordDialog({ name, onClose, act }: { name: string; onClose: () => void; act: Act }) {
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [busy, setBusy] = useState(false);
  const mismatch = b !== '' && a !== b;
  return (
    <Dialog
      open
      title={t('users.passwordTitle', { name })}
      description={t('users.passwordNote')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('sa.save'),
            busy,
            disabled: !a || a !== b,
            onClick: () => {
              setBusy(true);
              void act({ op: 'password', name, password: a }, t('users.passwordSet')).then((ok) => {
                setBusy(false);
                if (ok) onClose();
              });
            },
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t('users.newPassword')}>
          {(id) => (
            <TextInput
              id={id}
              type="password"
              autoComplete="new-password"
              value={a}
              onChange={(e) => setA(e.target.value)}
            />
          )}
        </Field>
        <Field label={t('users.repeatPassword')} error={mismatch ? t('users.mismatch') : null}>
          {(id) => (
            <TextInput
              id={id}
              type="password"
              autoComplete="new-password"
              value={b}
              onChange={(e) => setB(e.target.value)}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}

function DeleteUserDialog({ name, onClose, act }: { name: string; onClose: () => void; act: Act }) {
  const [removeHome, setRemoveHome] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      title={t('users.deleteTitle', { name })}
      description={t('ui3.security.users.deleteNote', { name })}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('users.delete'),
            destructive: true,
            busy,
            onClick: () => {
              setBusy(true);
              void act({ op: 'delete', name, removeHome }, t('users.deleted')).then((ok) => {
                setBusy(false);
                if (ok) onClose();
              });
            },
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-body">
          <Checkbox checked={removeHome} onCheckedChange={(v) => setRemoveHome(v === true)} />
          {t('users.removeHome')}
        </label>
        {removeHome && <Notice tone="warn">{t('ui3.security.users.removeHomeWarn')}</Notice>}
      </div>
    </Dialog>
  );
}

// ---- SSH keys ---------------------------------------------------------------------------

function KeysPanel({ sessionId, user }: { sessionId: string; user: UserAccount }) {
  const { sudo, sudoKey } = useServer(sessionId);
  const keys = useRemote(`${sessionId}|${user.home}|${sudoKey}`, () =>
    sysadminApi.keys(sessionId, user.home, sudo),
  );
  const [adding, setAdding] = useState(false);
  const [line, setLine] = useState('');
  const change = async (add: string | null, remove: string | null, done: string) => {
    const r = await runAction(
      (c) =>
        sysadminApi.keysChange(
          sessionId,
          { user: user.name, home: user.home, add, remove },
          sudo,
          c,
        ),
      done,
    );
    if (r !== null) {
      setLine('');
      setAdding(false);
      void keys.reload();
    }
  };
  return (
    <PanelSection
      title={t('users.keys')}
      className="border-t border-border pt-3"
      actions={
        <IconButton
          label={t('users.addKey')}
          icon={<Plus size={16} />}
          pressed={adding}
          onClick={() => setAdding((v) => !v)}
        />
      }
    >
      {keys.status === 'error' ? (
        <ErrorPanel variant="inline" error={keys.error} onRetry={() => void keys.reload()} />
      ) : !keys.data ? (
        <TextSkeleton lines={3} className="flex-none p-0" />
      ) : (
        <>
          <p className="truncate font-mono text-mono text-muted-foreground" title={keys.data.path}>
            {keys.data.path}
          </p>
          {keys.data.keys.length === 0 && (
            <p className="text-body text-muted-foreground">
              {keys.data.exists ? t('users.noKeys') : t('users.noKeysFile')}
            </p>
          )}
          <ControlSizeProvider size="sm">
            <ul className="flex flex-col gap-2">
              {keys.data.keys.map((k) => (
                <li
                  key={k.line}
                  className="flex items-start gap-2 rounded-lg border border-border p-2 text-caption"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <Badge variant="secondary">{k.keyType}</Badge>
                      <span className="truncate">{k.comment || '—'}</span>
                    </div>
                    <div
                      className="truncate font-mono text-mono text-muted-foreground select-text"
                      title={k.fingerprint ?? ''}
                    >
                      {k.fingerprint ?? t('users.badKey')}
                    </div>
                    {k.options && (
                      <div
                        className="truncate font-mono text-mono text-muted-foreground"
                        title={k.options}
                      >
                        {k.options}
                      </div>
                    )}
                  </div>
                  <IconButton
                    label={t('users.removeKey')}
                    icon={<Trash2 size={16} />}
                    variant="danger"
                    onClick={() => void change(null, k.line, t('users.keyRemoved'))}
                  />
                </li>
              ))}
            </ul>
          </ControlSizeProvider>
          {keys.data.invalid.length > 0 && (
            <Notice tone="warn">{t('users.invalidLines', { n: keys.data.invalid.length })}</Notice>
          )}
        </>
      )}
      {adding && (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={t('users.pasteKey')}
            placeholder="ssh-ed25519 AAAA… user@host"
            className="font-mono text-mono"
            rows={3}
            value={line}
            onChange={(e) => setLine(e.target.value)}
          />
          <Button
            variant="primary"
            disabled={!line.trim()}
            onClick={() => void change(line.trim(), null, t('users.keyAdded'))}
          >
            {t('users.addKey')}
          </Button>
        </div>
      )}
    </PanelSection>
  );
}

// ---- groups ---------------------------------------------------------------------------------

function GroupsTab({
  ov,
  loading,
  act,
  canAdmin,
}: {
  ov: UsersOverview;
  loading: boolean;
  act: Act;
  canAdmin: boolean;
}) {
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState<Kind>('regular');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [member, setMember] = useState('');
  const denied = canAdmin ? undefined : t('ui3.security.users.needRoot');
  const columns = useMemo<DataTableColumn<GroupEntry>[]>(
    () => [
      {
        id: 'name',
        header: t('users.col.name'),
        width: 160,
        grow: true,
        maxWidth: 280,
        pinned: true,
        selectable: true,
        cell: (g) =>
          ADMIN_GROUPS.includes(g.name) ? (
            <span className="flex min-w-0 items-center gap-1">
              <ShieldCheck
                aria-label={t('ui3.security.groups.admin')}
                className="size-(--icon) shrink-0 text-info"
              />
              <span className="truncate">{g.name}</span>
            </span>
          ) : (
            g.name
          ),
        sortValue: (g) => g.name,
      },
      {
        id: 'gid',
        header: 'GID',
        width: 72,
        align: 'end',
        cell: (g) => g.gid,
        sortValue: (g) => g.gid,
      },
      {
        id: 'kind',
        header: t('ui3.security.users.col.kind'),
        width: 104,
        cell: (g) => <KindBadge system={g.system} />,
        sortValue: (g) => (g.system ? 0 : 1),
      },
      {
        id: 'members',
        header: t('users.col.members'),
        width: 240,
        grow: 1,
        maxWidth: 480,
        cell: (g) => <GroupChips groups={g.members} markAdmin={false} />,
        cellTitle: (g) => g.members.join(', ') || undefined,
        sortValue: (g) => g.members.length,
        filterValue: (g) => g.members.join(' '),
      },
      {
        id: 'primary',
        header: t('users.col.primaryOf'),
        width: 180,
        maxWidth: 320,
        optional: true,
        cell: (g) => g.primaryOf.join(', ') || '—',
        sortValue: (g) => g.primaryOf.length,
        filterValue: (g) => g.primaryOf.join(' '),
      },
    ],
    [],
  );
  const counts = useMemo(() => {
    const system = ov.groups.filter((g) => g.system).length;
    return { system, regular: ov.groups.length - system, all: ov.groups.length };
  }, [ov.groups]);
  const rows = useMemo(
    () => ov.groups.filter((g) => kind === 'all' || (kind === 'system' ? g.system : !g.system)),
    [ov.groups, kind],
  );
  const group = ov.groups.find((g) => g.name === selected) ?? null;
  const table = (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('users.tab.groups')} bordered={false}>
          <SearchInput
            value={filter}
            onValueChange={setFilter}
            placeholder={t('sa.filter')}
            className="w-56 shrink-0"
          />
          <SegmentedTabs<Kind>
            compact
            aria-label={t('ui3.security.users.kindFilter')}
            value={kind}
            onChange={setKind}
            items={[
              {
                value: 'regular',
                label: t('ui3.security.groups.kind.regular'),
                count: loading ? undefined : counts.regular,
              },
              {
                value: 'system',
                label: t('ui3.security.groups.kind.system'),
                count: loading ? undefined : counts.system,
              },
              {
                value: 'all',
                label: t('ui3.security.users.kind.all'),
                count: loading ? undefined : counts.all,
              },
            ]}
          />
          <ToolbarSpacer />
          <Button
            variant="primary"
            icon={<Plus size={16} />}
            disabled={!canAdmin || loading}
            title={denied}
            onClick={() => setCreating(true)}
          >
            {t('users.createGroup')}
          </Button>
        </Toolbar>
      }
    >
      <DataTable
        className="min-h-0 flex-1"
        label={t('users.tab.groups')}
        tableId="sysadmin-groups"
        rows={rows}
        columns={columns}
        getRowId={(g) => g.name}
        filterText={filter}
        loading={loading}
        selected={selected ? [selected] : []}
        onSelectionChange={(s) => setSelected(s[0] ?? null)}
        typeahead={(g) => g.name}
        empty={
          <NothingHere
            filtered={filter !== '' || kind !== 'all'}
            onReset={() => {
              setFilter('');
              setKind('all');
            }}
          />
        }
      />
    </Panel>
  );
  return (
    <>
      {/* The details follow the selection: no group selected — no details pane. */}
      <DetailsSplit
        direction="horizontal"
        id="sysadmin-groups-details"
        defaultSize={320}
        minSize={260}
        maxSize={520}
        minOtherSize={360}
        details={
          group && (
            <Panel
              className="flex-1"
              aria-label={group.name}
              title={group.name}
              description={<KindBadge system={group.system} />}
              actions={
                <IconButton label={t('sa.close')} icon={<X />} onClick={() => setSelected(null)} />
              }
              padded
              scroll
              bodyClassName="gap-3"
            >
              <dl className="flex flex-col gap-1">
                <Detail k="GID">{group.gid}</Detail>
                <Detail k={t('users.col.primaryOf')}>{group.primaryOf.join(', ') || '—'}</Detail>
              </dl>
              {ADMIN_GROUPS.includes(group.name) && (
                <Notice>{t('ui3.security.groups.adminNote', { group: group.name })}</Notice>
              )}
              <PanelSection title={`${t('users.col.members')} (${group.members.length})`}>
                <ControlSizeProvider size="sm">
                  <ul className="flex flex-col">
                    {group.members.map((m) => (
                      <li
                        key={m}
                        className="flex h-(--table-row-height) items-center gap-2 text-body"
                      >
                        <span className="min-w-0 flex-1 truncate">{m}</span>
                        <IconButton
                          label={t('users.removeMember', { user: m })}
                          icon={<X />}
                          variant="danger"
                          disabled={!canAdmin}
                          onClick={() =>
                            void act(
                              { op: 'groupMember', user: m, group: group.name, add: false },
                              t('users.memberRemoved'),
                            )
                          }
                        />
                      </li>
                    ))}
                    {group.members.length === 0 && (
                      <li className="text-body text-subtle-foreground">—</li>
                    )}
                  </ul>
                </ControlSizeProvider>
              </PanelSection>
              <div className="flex items-end gap-2">
                <Choice
                  label={t('users.addMember')}
                  value={member}
                  onChange={setMember}
                  placeholder={t('users.addMember')}
                  disabled={!canAdmin}
                  options={ov.users
                    .filter((u) => !group.members.includes(u.name))
                    .map((u) => ({ value: u.name, label: u.name }))}
                />
                <Button
                  disabled={!member || !canAdmin}
                  title={denied}
                  onClick={() =>
                    void act(
                      { op: 'groupMember', user: member, group: group.name, add: true },
                      t('users.memberAdded'),
                    ).then(() => setMember(''))
                  }
                >
                  {t('users.add')}
                </Button>
              </div>
              <div>
                <Button
                  variant="danger"
                  icon={<Trash2 size={16} />}
                  disabled={!canAdmin}
                  title={denied}
                  onClick={() =>
                    void act({ op: 'groupDelete', name: group.name }, t('users.groupDeleted')).then(
                      (ok) => {
                        if (ok) setSelected(null);
                      },
                    )
                  }
                >
                  {t('users.deleteGroup')}
                </Button>
              </div>
            </Panel>
          )
        }
      >
        {table}
      </DetailsSplit>
      {creating && <GroupDialog onClose={() => setCreating(false)} act={act} />}
    </>
  );
}

function GroupDialog({ onClose, act }: { onClose: () => void; act: Act }) {
  const [name, setName] = useState('');
  const [gid, setGid] = useState('');
  const [system, setSystem] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      title={t('users.createGroup')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('users.createGroup'),
            busy,
            disabled: !name.trim(),
            onClick: () => {
              setBusy(true);
              void act(
                { op: 'groupCreate', name: name.trim(), gid: gid ? Number(gid) : null, system },
                t('users.groupCreated'),
              ).then((ok) => {
                setBusy(false);
                if (ok) onClose();
              });
            },
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t('users.col.name')}>
          {(id) => <TextInput id={id} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="GID" hint={t('users.uidHint')}>
          {(id) => (
            <TextInput
              id={id}
              inputMode="numeric"
              value={gid}
              onChange={(e) => setGid(e.target.value.replace(/\D/g, ''))}
            />
          )}
        </Field>
        <label className="flex items-center gap-2 text-body">
          <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} />
          {t('users.systemGroup')}
        </label>
      </div>
    </Dialog>
  );
}

// ---- sessions --------------------------------------------------------------------------------

function SessionsTab({ ov, loading }: { ov: UsersOverview; loading: boolean }) {
  const now = useMemo<DataTableColumn<LoginSession>[]>(
    () => [
      {
        id: 'user',
        header: t('users.col.user'),
        width: 140,
        maxWidth: 240,
        pinned: true,
        cell: (s) => s.user,
        sortValue: (s) => s.user,
      },
      {
        id: 'tty',
        header: 'TTY',
        width: 100,
        className: 'font-mono text-mono',
        cell: (s) => s.tty,
        sortValue: (s) => s.tty,
      },
      {
        id: 'from',
        header: t('users.col.from'),
        width: 200,
        grow: true,
        maxWidth: 360,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (s) => s.from ?? '—',
        sortValue: (s) => s.from ?? '',
      },
      {
        id: 'since',
        header: t('users.col.since'),
        width: 180,
        cell: (s) => s.since,
        sortValue: (s) => s.since,
      },
    ],
    [],
  );
  const last = useMemo<DataTableColumn<LastLogin>[]>(
    () => [
      {
        id: 'user',
        header: t('users.col.user'),
        width: 140,
        maxWidth: 240,
        pinned: true,
        cell: (s) => s.user,
        sortValue: (s) => s.user,
      },
      {
        id: 'tty',
        header: 'TTY',
        width: 100,
        className: 'font-mono text-mono',
        cell: (s) => s.tty,
        sortValue: (s) => s.tty,
      },
      {
        id: 'from',
        header: t('users.col.from'),
        width: 200,
        maxWidth: 360,
        grow: 0.5,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (s) => s.from ?? '—',
        sortValue: (s) => s.from ?? '',
      },
      {
        id: 'when',
        header: t('users.col.when'),
        width: 300,
        grow: 1,
        maxWidth: 480,
        className: 'font-mono text-mono',
        cell: (s) => s.when,
      },
      {
        id: 'active',
        header: t('users.col.state'),
        width: 140,
        cell: (s) =>
          s.active ? (
            <StatusIndicator status="ok" label={t('ui3.security.sessions.active')} />
          ) : (
            <StatusIndicator status="stopped" label={t('ui3.security.sessions.ended')} />
          ),
        sortValue: (s) => (s.active ? 0 : 1),
      },
    ],
    [],
  );
  // Two equal cards, one over the other (ТЗ: two blocks — 50/50); each table scrolls itself.
  return (
    <PanelGrid cols={1}>
      <Panel
        title={t('users.activeSessions')}
        description={loading ? undefined : String(ov.sessions.length)}
      >
        <DataTable
          className="min-h-0 flex-1"
          label={t('users.activeSessions')}
          tableId="sysadmin-sessions"
          rows={ov.sessions}
          columns={now}
          getRowId={(s) => `${s.user}|${s.tty}|${s.since}`}
          loading={loading}
          empty={<EmptyState title={t('users.noSessions')} />}
        />
      </Panel>
      <Panel title={t('users.lastLogins')} padded={!ov.lastAvailable}>
        {!ov.lastAvailable ? (
          <Notice>{t('users.noLast')}</Notice>
        ) : (
          <DataTable
            className="min-h-0 flex-1"
            label={t('users.lastLogins')}
            tableId="sysadmin-last-logins"
            rows={ov.lastLogins}
            columns={last}
            getRowId={(s) => `${s.user}|${s.tty}|${s.when}`}
            loading={loading}
            empty={<EmptyState title={t('users.noLogins')} />}
          />
        )}
      </Panel>
    </PanelGrid>
  );
}
