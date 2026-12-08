import { useMemo, useState } from 'react';
import { KeyRound, Lock, Pencil, Plus, RefreshCw, Trash2, Unlock, UserPlus, X } from 'lucide-react';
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
import { ListSkeleton } from '../../../components/ListSkeleton';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { Checkbox } from '../../../shared/ui/checkbox';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Textarea } from '../../../shared/ui/textarea';
import type { SectionViewProps } from '../sections';
import { sysadminApi } from './api';
import {
  Detail,
  ErrorPanel,
  Notice,
  SudoControl,
  Toolbar,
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
 * Users & permissions (ТЗ §16): accounts and groups with their ids, homes,
 * shells and memberships, who is logged in, SSH authorized keys, and file
 * permissions with the RWX matrix and the ACL editor.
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
  const { caps, sudo, sudoKey } = useServer(sessionId);
  const data = useRemote(caps ? `${sessionId}|${sudoKey}` : null, () =>
    sysadminApi.users(sessionId, sudo),
  );
  const ov = data.data;
  const act = async (action: UserAction, done: string) => {
    const r = await runAction((c) => sysadminApi.userAction(sessionId, action, sudo, c), done);
    if (r !== null) void data.reload();
    return r !== null;
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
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
        <div className="flex-1" />
        <SudoControl sessionId={sessionId} />
        {tab !== 'perms' && (
          <Button
            size="sm"
            icon={<RefreshCw size={16} />}
            busy={data.status === 'loading'}
            onClick={() => void data.reload()}
          >
            {t('sa.refresh')}
          </Button>
        )}
      </Toolbar>
      {tab === 'perms' ? (
        <PermissionsView key={seed.n} sessionId={sessionId} initialPath={seed.path} />
      ) : data.status === 'error' && !ov ? (
        <ErrorPanel error={data.error} onRetry={() => void data.reload()} />
      ) : !ov ? (
        <ListSkeleton rows={8} className="p-4" />
      ) : (
        <>
          {ov.truncated && (
            <div className="px-4 pt-2">
              <Notice tone="warn">{t('sa.truncated')}</Notice>
            </div>
          )}
          {tab === 'users' && (
            <UsersTab
              key={seed.n}
              sessionId={sessionId}
              ov={ov}
              act={act}
              initialUser={seed.user}
            />
          )}
          {tab === 'groups' && <GroupsTab ov={ov} act={act} />}
          {tab === 'sessions' && <SessionsTab ov={ov} />}
        </>
      )}
    </div>
  );
}

type Act = (action: UserAction, done: string) => Promise<boolean>;

// ---- users -----------------------------------------------------------------------------

function UsersTab({
  sessionId,
  ov,
  act,
  // ── s7a: links ──
  initialUser,
  // ── end s7a ──
}: {
  sessionId: string;
  ov: UsersOverview;
  act: Act;
  // ── s7a: links ──
  /** A user a link asked for (a system account is shown too). */
  initialUser?: string;
  // ── end s7a ──
}) {
  const [filter, setFilter] = useState('');
  const [system, setSystem] = useState(
    !!initialUser && !!ov.users.find((u) => u.name === initialUser)?.system,
  );
  const [selected, setSelected] = useState<string | null>(
    initialUser && ov.users.some((u) => u.name === initialUser) ? initialUser : null,
  );
  const [dialog, setDialog] = useState<null | 'create' | 'edit' | 'password' | 'delete'>(null);
  const columns = useMemo<DataTableColumn<UserAccount>[]>(
    () => [
      {
        id: 'name',
        header: t('users.col.name'),
        width: 160,
        cell: (u) => u.name,
        sortValue: (u) => u.name,
      },
      {
        id: 'uid',
        header: 'UID',
        width: 70,
        align: 'end',
        cell: (u) => u.uid,
        sortValue: (u) => u.uid,
      },
      {
        id: 'group',
        header: t('users.col.group'),
        width: 120,
        cell: (u) => u.group ?? u.gid,
        sortValue: (u) => u.group ?? String(u.gid),
      },
      { id: 'home', header: t('users.col.home'), width: 180, grow: true, cell: (u) => u.home },
      { id: 'shell', header: t('users.col.shell'), width: 150, cell: (u) => u.shell },
      {
        id: 'groups',
        header: t('users.col.groups'),
        width: 180,
        optional: true,
        cell: (u) => u.groups.join(', '),
      },
      {
        id: 'state',
        header: t('users.col.state'),
        width: 120,
        optional: true,
        cell: (u) => userState(u),
      },
    ],
    [],
  );
  const q = filter.trim().toLowerCase();
  const rows = ov.users.filter(
    (u) =>
      (system || !u.system) &&
      (!q || u.name.toLowerCase().includes(q) || u.gecos.toLowerCase().includes(q)),
  );
  const user = ov.users.find((u) => u.name === selected) ?? null;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          <TextInput
            className="max-w-xs"
            placeholder={t('sa.filter')}
            aria-label={t('sa.filter')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} />
            {t('users.showSystem')}
          </label>
          <div className="flex-1" />
          <Button
            size="sm"
            variant="primary"
            icon={<UserPlus size={16} />}
            onClick={() => setDialog('create')}
          >
            {t('users.create')}
          </Button>
        </div>
        <DataTable
          className="min-h-0 flex-1"
          label={t('users.tab.users')}
          tableId="sysadmin-users"
          rows={rows}
          columns={columns}
          getRowId={(u) => u.name}
          selected={selected ? [selected] : []}
          onSelectionChange={(s) => setSelected(s[0] ?? null)}
          typeahead={(u) => u.name}
          empty={<p className="p-4 text-sm text-muted-foreground">{t('sa.nothing')}</p>}
        />
      </div>
      {user && (
        <aside className="flex w-96 shrink-0 flex-col gap-3 overflow-auto border-l border-border p-4">
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 flex-1 truncate font-semibold">{user.name}</h3>
            <IconButton
              label={t('sa.close')}
              icon={<X size={16} />}
              onClick={() => setSelected(null)}
            />
          </div>
          <dl className="flex flex-col gap-1">
            <Detail k={t('users.col.fullName')}>{user.gecos || '—'}</Detail>
            <Detail k="UID / GID">{`${user.uid} / ${user.gid}`}</Detail>
            <Detail k={t('users.col.group')}>{user.group ?? '—'}</Detail>
            <Detail k={t('users.col.home')}>{user.home}</Detail>
            <Detail k={t('users.col.shell')}>{user.shell}</Detail>
            <Detail k={t('users.col.groups')}>{user.groups.join(', ') || '—'}</Detail>
            <Detail k={t('users.col.state')}>{userState(user)}</Detail>
          </dl>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon={<Pencil size={16} />} onClick={() => setDialog('edit')}>
              {t('users.edit')}
            </Button>
            <Button size="sm" icon={<KeyRound size={16} />} onClick={() => setDialog('password')}>
              {t('users.password')}
            </Button>
            {user.password === 'locked' ? (
              <Button
                size="sm"
                icon={<Unlock size={16} />}
                onClick={() => void act({ op: 'unlock', name: user.name }, t('users.unlocked'))}
              >
                {t('users.unlock')}
              </Button>
            ) : (
              <Button
                size="sm"
                icon={<Lock size={16} />}
                onClick={() => void act({ op: 'lock', name: user.name }, t('users.locked'))}
              >
                {t('users.lock')}
              </Button>
            )}
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 size={16} />}
              onClick={() => setDialog('delete')}
            >
              {t('users.delete')}
            </Button>
          </div>
          <KeysPanel sessionId={sessionId} user={user} />
        </aside>
      )}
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
    </div>
  );
}

function userState(u: UserAccount): string {
  const parts = [u.canLogin ? t('users.canLogin') : t('users.noLogin')];
  if (u.password) parts.push(t(`users.pw.${u.password}`));
  if (u.system) parts.push(t('users.system'));
  return parts.join(' · ');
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
          <label className="col-span-2 flex items-center gap-2 text-sm">
            <Checkbox checked={moveHome} onCheckedChange={(v) => setMoveHome(v === true)} />
            {t('users.moveHome')}
          </label>
        ) : (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={createHome} onCheckedChange={(v) => setCreateHome(v === true)} />
              {t('users.createHome')}
            </label>
            <label className="flex items-center gap-2 text-sm">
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
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={removeHome} onCheckedChange={(v) => setRemoveHome(v === true)} />
        {t('users.removeHome')}
      </label>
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
    <section
      aria-label={t('users.keys')}
      className="flex flex-col gap-2 border-t border-border pt-3"
    >
      <div className="flex items-center gap-2">
        <h4 className="flex-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('users.keys')}
        </h4>
        <IconButton
          label={t('users.addKey')}
          icon={<Plus size={16} />}
          onClick={() => setAdding((v) => !v)}
        />
      </div>
      {keys.status === 'error' ? (
        <ErrorPanel error={keys.error} onRetry={() => void keys.reload()} />
      ) : !keys.data ? (
        <ListSkeleton rows={2} />
      ) : (
        <>
          <p className="truncate font-mono text-xs text-muted-foreground" title={keys.data.path}>
            {keys.data.path}
          </p>
          {keys.data.keys.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {keys.data.exists ? t('users.noKeys') : t('users.noKeysFile')}
            </p>
          )}
          <ul className="flex flex-col gap-2">
            {keys.data.keys.map((k) => (
              <li
                key={k.line}
                className="flex items-start gap-2 rounded-md border border-border p-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1">
                    <Badge variant="secondary">{k.keyType}</Badge>
                    <span className="truncate">{k.comment || '—'}</span>
                  </div>
                  <div
                    className="truncate font-mono text-muted-foreground"
                    title={k.fingerprint ?? ''}
                  >
                    {k.fingerprint ?? t('users.badKey')}
                  </div>
                  {k.options && (
                    <div className="truncate font-mono text-muted-foreground" title={k.options}>
                      {k.options}
                    </div>
                  )}
                </div>
                <IconButton
                  label={t('users.removeKey')}
                  icon={<Trash2 size={16} />}
                  onClick={() => void change(null, k.line, t('users.keyRemoved'))}
                />
              </li>
            ))}
          </ul>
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
            className="font-mono text-xs"
            rows={3}
            value={line}
            onChange={(e) => setLine(e.target.value)}
          />
          <Button
            size="sm"
            variant="primary"
            disabled={!line.trim()}
            onClick={() => void change(line.trim(), null, t('users.keyAdded'))}
          >
            {t('users.addKey')}
          </Button>
        </div>
      )}
    </section>
  );
}

// ---- groups ---------------------------------------------------------------------------------

function GroupsTab({ ov, act }: { ov: UsersOverview; act: Act }) {
  const [filter, setFilter] = useState('');
  const [system, setSystem] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [member, setMember] = useState('');
  const columns = useMemo<DataTableColumn<GroupEntry>[]>(
    () => [
      {
        id: 'name',
        header: t('users.col.name'),
        width: 180,
        cell: (g) => g.name,
        sortValue: (g) => g.name,
      },
      {
        id: 'gid',
        header: 'GID',
        width: 80,
        align: 'end',
        cell: (g) => g.gid,
        sortValue: (g) => g.gid,
      },
      {
        id: 'members',
        header: t('users.col.members'),
        width: 260,
        grow: true,
        cell: (g) => g.members.join(', '),
      },
      {
        id: 'primary',
        header: t('users.col.primaryOf'),
        width: 180,
        optional: true,
        cell: (g) => g.primaryOf.join(', '),
      },
    ],
    [],
  );
  const q = filter.trim().toLowerCase();
  const rows = ov.groups.filter(
    (g) => (system || !g.system) && (!q || g.name.toLowerCase().includes(q)),
  );
  const group = ov.groups.find((g) => g.name === selected) ?? null;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          <TextInput
            className="max-w-xs"
            placeholder={t('sa.filter')}
            aria-label={t('sa.filter')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} />
            {t('users.showSystemGroups')}
          </label>
          <div className="flex-1" />
          <Button
            size="sm"
            variant="primary"
            icon={<Plus size={16} />}
            onClick={() => setCreating(true)}
          >
            {t('users.createGroup')}
          </Button>
        </div>
        <DataTable
          className="min-h-0 flex-1"
          label={t('users.tab.groups')}
          tableId="sysadmin-groups"
          rows={rows}
          columns={columns}
          getRowId={(g) => g.name}
          selected={selected ? [selected] : []}
          onSelectionChange={(s) => setSelected(s[0] ?? null)}
          typeahead={(g) => g.name}
          empty={<p className="p-4 text-sm text-muted-foreground">{t('sa.nothing')}</p>}
        />
      </div>
      {group && (
        <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-auto border-l border-border p-4">
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 flex-1 truncate font-semibold">{group.name}</h3>
            <IconButton
              label={t('sa.close')}
              icon={<X size={16} />}
              onClick={() => setSelected(null)}
            />
          </div>
          <dl className="flex flex-col gap-1">
            <Detail k="GID">{group.gid}</Detail>
            <Detail k={t('users.col.primaryOf')}>{group.primaryOf.join(', ') || '—'}</Detail>
          </dl>
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {t('users.col.members')}
          </h4>
          <ul className="flex flex-col gap-1">
            {group.members.map((m) => (
              <li key={m} className="flex items-center gap-2 text-sm">
                <span className="flex-1">{m}</span>
                <IconButton
                  label={t('users.removeMember', { user: m })}
                  icon={<X size={16} />}
                  onClick={() =>
                    void act(
                      { op: 'groupMember', user: m, group: group.name, add: false },
                      t('users.memberRemoved'),
                    )
                  }
                />
              </li>
            ))}
            {group.members.length === 0 && <li className="text-sm text-muted-foreground">—</li>}
          </ul>
          <div className="flex items-end gap-2">
            <Choice
              label={t('users.addMember')}
              value={member}
              onChange={setMember}
              placeholder={t('users.addMember')}
              options={ov.users
                .filter((u) => !group.members.includes(u.name))
                .map((u) => ({ value: u.name, label: u.name }))}
            />
            <Button
              size="lg"
              disabled={!member}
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
          <Button
            size="sm"
            variant="danger"
            icon={<Trash2 size={16} />}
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
        </aside>
      )}
      {creating && <GroupDialog onClose={() => setCreating(false)} act={act} />}
    </div>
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
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} />
          {t('users.systemGroup')}
        </label>
      </div>
    </Dialog>
  );
}

// ---- sessions --------------------------------------------------------------------------------

function SessionsTab({ ov }: { ov: UsersOverview }) {
  const now = useMemo<DataTableColumn<LoginSession>[]>(
    () => [
      {
        id: 'user',
        header: t('users.col.user'),
        width: 140,
        cell: (s) => s.user,
        sortValue: (s) => s.user,
      },
      { id: 'tty', header: 'TTY', width: 100, cell: (s) => s.tty },
      {
        id: 'from',
        header: t('users.col.from'),
        width: 200,
        grow: true,
        cell: (s) => s.from ?? '—',
      },
      { id: 'since', header: t('users.col.since'), width: 180, cell: (s) => s.since },
    ],
    [],
  );
  const last = useMemo<DataTableColumn<LastLogin>[]>(
    () => [
      { id: 'user', header: t('users.col.user'), width: 140, cell: (s) => s.user },
      { id: 'tty', header: 'TTY', width: 100, cell: (s) => s.tty },
      { id: 'from', header: t('users.col.from'), width: 200, cell: (s) => s.from ?? '—' },
      { id: 'when', header: t('users.col.when'), width: 300, grow: true, cell: (s) => s.when },
    ],
    [],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {t('users.activeSessions')}
      </h3>
      <DataTable
        className="max-h-64 min-h-24"
        label={t('users.activeSessions')}
        rows={ov.sessions}
        columns={now}
        getRowId={(s) => `${s.user}|${s.tty}|${s.since}`}
        empty={<p className="p-2 text-sm text-muted-foreground">{t('users.noSessions')}</p>}
      />
      <h3 className="pt-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {t('users.lastLogins')}
      </h3>
      {!ov.lastAvailable ? (
        <Notice>{t('users.noLast')}</Notice>
      ) : (
        <DataTable
          className="min-h-0 flex-1"
          label={t('users.lastLogins')}
          rows={ov.lastLogins}
          columns={last}
          getRowId={(s) => `${s.user}|${s.tty}|${s.when}`}
          empty={<p className="p-2 text-sm text-muted-foreground">{t('users.noLogins')}</p>}
        />
      )}
    </div>
  );
}
