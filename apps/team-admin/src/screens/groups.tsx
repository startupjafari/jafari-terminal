import { useState } from 'react';
import { FolderTree, Pencil, Plus, Trash2 } from 'lucide-react';
import type { ServerGroup } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { ENVIRONMENTS, ENV_PRINCIPAL, groupPrincipal, isValidPrincipal } from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';

interface GroupRow extends ServerGroup {
  servers: number;
  policies: number;
}

export function GroupsScreen() {
  const api = useApi();
  const query = useQuery(async () => {
    const [groups, servers, policies] = await Promise.all([
      api.listGroups(),
      api.listServers(),
      api.listPolicies(),
    ]);
    return groups.map<GroupRow>((g) => ({
      ...g,
      servers: servers.filter((s) => s.groupId === g.id).length,
      policies: policies.filter((p) => p.groupIds.includes(g.id)).length,
    }));
  }, 'groups');
  const [editing, setEditing] = useState<ServerGroup | 'new'>();
  const [deleting, setDeleting] = useState<GroupRow>();
  const action = useAction();

  const columns: Column<GroupRow>[] = [
    {
      id: 'name',
      header: t('groups.col.name'),
      cell: (g) => <span className="font-medium">{g.name}</span>,
    },
    {
      id: 'principal',
      header: t('groups.col.principal'),
      cell: (g) => <span className="font-mono text-mono">{g.principal}</span>,
    },
    { id: 'servers', header: t('groups.col.servers'), cell: (g) => g.servers },
    { id: 'policies', header: t('groups.col.policies'), cell: (g) => g.policies },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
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
      <QueryView
        query={query}
        isEmpty={(rows) => rows.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<FolderTree />}
            title={t('groups.empty.title')}
            description={t('groups.empty.description')}
            action={<Button onClick={() => setEditing('new')}>{t('groups.add')}</Button>}
          />
        }
      >
        {(rows) => (
          <DataTable caption={t('nav.groups')} columns={columns} rows={rows} rowKey={(g) => g.id} />
        )}
      </QueryView>

      {editing && (
        <GroupDialog
          group={editing === 'new' ? undefined : editing}
          taken={(query.data ?? [])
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
