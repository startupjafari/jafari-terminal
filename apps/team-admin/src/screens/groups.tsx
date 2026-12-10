import { useMemo, useState } from 'react';
import { FolderTree, Pencil, Plus, Server, ServerOff, ShieldCheck, Trash2 } from 'lucide-react';
import type { ServerGroup } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CopyIconButton } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { ENVIRONMENTS, ENV_PRINCIPAL, groupPrincipal, isValidPrincipal } from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';

interface GroupRow extends ServerGroup {
  servers: number;
  policies: number;
}

interface GroupsData {
  rows: GroupRow[];
  /** Servers of the space, and those of them that belong to a group. */
  servers: number;
  grouped: number;
  /** Policies of the space, and those of them that name a group. */
  policies: number;
  withGroups: number;
}

/**
 * The reference screen of the redesign (REDESIGN.md): header with the primary
 * action, a row of equal KPI tiles, a toolbar (search left, counter right) and the
 * table card that reaches the bottom of the page. The three states replace the
 * table in the same box; tiles and toolbar stay where they are.
 */
export function GroupsScreen() {
  const api = useApi();
  const query = useQuery(async (): Promise<GroupsData> => {
    const [groups, servers, policies] = await Promise.all([
      api.listGroups(),
      api.listServers(),
      api.listPolicies(),
    ]);
    return {
      rows: groups.map<GroupRow>((g) => ({
        ...g,
        servers: servers.filter((s) => s.groupId === g.id).length,
        policies: policies.filter((p) => p.groupIds.includes(g.id)).length,
      })),
      servers: servers.length,
      grouped: servers.filter((s) => groups.some((g) => g.id === s.groupId)).length,
      policies: policies.length,
      withGroups: policies.filter((p) => p.groupIds.length > 0).length,
    };
  }, 'groups');
  const [editing, setEditing] = useState<ServerGroup | 'new'>();
  const [deleting, setDeleting] = useState<GroupRow>();
  const [search, setSearch] = useState('');
  const action = useAction();

  const data = query.data;
  const all = data?.rows;
  const needle = search.trim().toLowerCase();
  const shown = useMemo(
    () =>
      (all ?? []).filter(
        (g) =>
          !needle ||
          g.name.toLowerCase().includes(needle) ||
          g.principal.toLowerCase().includes(needle),
      ),
    [all, needle],
  );
  const ungrouped = data ? data.servers - data.grouped : undefined;

  const columns: Column<GroupRow>[] = [
    {
      id: 'name',
      header: t('groups.col.name'),
      className: 'w-[30%]',
      sortValue: (g) => g.name,
      cell: (g) => <span className="font-medium">{g.name}</span>,
    },
    {
      id: 'principal',
      header: t('groups.col.principal'),
      sortValue: (g) => g.principal,
      cell: (g) => (
        <span className="flex items-center gap-1">
          <span className="font-mono text-mono">{g.principal}</span>
          <CopyIconButton
            value={g.principal}
            label={t('groups.copyPrincipal', { principal: g.principal })}
          />
        </span>
      ),
    },
    {
      id: 'servers',
      header: t('groups.col.servers'),
      className: 'w-36',
      numeric: true,
      sortValue: (g) => g.servers,
      cell: (g) => g.servers,
    },
    {
      id: 'policies',
      header: t('groups.col.policies'),
      className: 'w-36',
      numeric: true,
      sortValue: (g) => g.policies,
      cell: (g) => g.policies,
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-28',
      actions: true,
      cell: (g) => (
        <>
          <IconButton
            label={t('groups.edit', { name: g.name })}
            icon={<Pencil />}
            onClick={() => setEditing(g)}
          />
          <IconButton
            label={t('groups.delete.action', { name: g.name })}
            icon={<Trash2 />}
            variant="danger"
            onClick={() => setDeleting(g)}
          />
        </>
      ),
    },
  ];

  return (
    <Page
      title={t('nav.groups')}
      subtitle={t('groups.subtitle')}
      actions={
        <Button onClick={() => setEditing('new')}>
          <Plus aria-hidden />
          {t('groups.add')}
        </Button>
      }
    >
      <StatGrid>
        <MetricTile
          icon={FolderTree}
          label={t('groups.kpi.groups')}
          value={all?.length}
          hint={t('groups.kpi.groupsHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Server}
          tone="success"
          label={t('groups.kpi.servers')}
          value={data?.grouped}
          hint={data ? t('groups.kpi.serversHint', { n: data.servers }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={ServerOff}
          tone={ungrouped ? 'warning' : 'default'}
          label={t('groups.kpi.ungrouped')}
          value={ungrouped}
          hint={t('groups.kpi.ungroupedHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={ShieldCheck}
          tone="info"
          label={t('groups.kpi.policies')}
          value={data?.withGroups}
          hint={data ? t('groups.kpi.policiesHint', { n: data.policies }) : ''}
          loading={query.loading}
        />
      </StatGrid>

      <Toolbar
        actions={
          all && (
            <ToolbarCount>
              {t('groups.count', { shown: shown.length, total: all.length })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={search}
          onValueChange={setSearch}
          placeholder={t('groups.search')}
          disabled={!all?.length}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={5}
        isEmpty={(d) => d.rows.length === 0}
        empty={
          <EmptyState
            bordered
            icon={<FolderTree />}
            title={t('groups.empty.title')}
            description={t('groups.empty.description')}
            action={
              <Button onClick={() => setEditing('new')}>
                <Plus aria-hidden />
                {t('groups.add')}
              </Button>
            }
          />
        }
      >
        {() => (
          <DataTable
            fill
            caption={t('nav.groups')}
            columns={columns}
            rows={shown}
            rowKey={(g) => g.id}
            initialSort={{ key: 'name', dir: 'asc' }}
            empty={<EmptyState kind="filtered" onResetFilter={() => setSearch('')} />}
          />
        )}
      </QueryView>

      {editing && (
        <GroupDialog
          group={editing === 'new' ? undefined : editing}
          taken={(all ?? [])
            .filter((g) => editing === 'new' || g.id !== editing.id)
            .map((g) => g.principal)}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) query.reload();
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        title={t('groups.delete.title', { name: deleting?.name ?? '' })}
        confirmLabel={t('common.delete')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void action
            .run(() => api.deleteGroup(target.id), t('groups.deleted', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setDeleting(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>
          {t('groups.delete.effect', {
            principal: deleting?.principal ?? '',
            policies: deleting?.policies ?? 0,
          })}
        </p>
        {deleting && deleting.servers > 0 && (
          <p className="text-warning">{t('groups.delete.hasServers', { n: deleting.servers })}</p>
        )}
      </ConfirmDialog>
    </Page>
  );
}

function GroupDialog({
  group,
  taken,
  onClose,
}: {
  group: ServerGroup | undefined;
  taken: readonly string[];
  onClose: (saved: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [name, setName] = useState(group?.name ?? '');
  // A new group's principal follows the name until the admin edits it by hand.
  const [principalEdited, setPrincipalEdited] = useState<string>();
  const [tried, setTried] = useState(false);
  const principal = group ? group.principal : (principalEdited ?? groupPrincipal(name));

  const reserved = ENVIRONMENTS.map((e) => ENV_PRINCIPAL[e]);
  const errors = {
    name: name.trim() ? undefined : t('common.required'),
    // The server refuses a group principal outside the `grp-` namespace.
    principal: !isValidPrincipal(principal)
      ? t('principals.problem.invalid')
      : !/^grp-./.test(principal)
        ? t('groups.form.principalPrefix')
        : reserved.includes(principal) || taken.includes(principal)
          ? t('groups.form.principalTaken')
          : undefined,
  };

  const submit = () => {
    setTried(true);
    if (errors.name || errors.principal) return;
    const input = { name: name.trim(), principal };
    void action
      .run(
        () => (group ? api.updateGroup(group.id, input) : api.createGroup(input)),
        t('groups.saved', { name: input.name }),
      )
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={group ? t('groups.edit', { name: group.name }) : t('groups.add')}
      description={t('groups.form.description')}
      submitLabel={group ? t('common.save') : t('groups.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <Field label={t('groups.col.name')} error={tried ? errors.name : undefined}>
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
      <Field
        label={t('groups.col.principal')}
        hint={group ? t('groups.form.principalFixed') : t('groups.form.principalHint')}
        error={tried ? errors.principal : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Input
            id={id}
            value={principal}
            readOnly={group !== undefined}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            className="font-mono"
            onChange={(e) => setPrincipalEdited(e.target.value.toLowerCase())}
          />
        )}
      </Field>
    </FormDialog>
  );
}
