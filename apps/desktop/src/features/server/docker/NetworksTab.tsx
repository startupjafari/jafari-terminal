import { useMemo, useState } from 'react';
import { FileSearch, Link2, Plus, RefreshCw, Trash2, Unlink } from 'lucide-react';
import type { DockerContainer, DockerNetwork, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import { Input } from '../../../shared/ui/input';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { InspectDialog } from './ContainersTab';
import { validCidr, validIp, validName } from './model';
import { LoadError, PromptDialog, runAction, type Loaded } from './shared';

type Dialog =
  | { kind: 'create' }
  | { kind: 'connect'; n: DockerNetwork }
  | { kind: 'disconnect'; n: DockerNetwork }
  | { kind: 'inspect'; n: DockerNetwork }
  | null;

/**
 * Networks (ТЗ §7): driver, subnet, gateway and attached containers; create,
 * remove, connect and disconnect containers. Docker's own networks (bridge,
 * host, none) cannot be removed and are marked.
 */
export function NetworksTab({
  sessionId,
  sudo,
  list,
  containers,
}: {
  sessionId: string;
  sudo: SudoChoice;
  list: Loaded<DockerNetwork[]>;
  containers: readonly DockerContainer[];
}) {
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const networks = useMemo(() => list.data ?? [], [list.data]);
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return networks.filter(
      (n) =>
        !q ||
        n.name.toLowerCase().includes(q) ||
        n.subnets.some((s) => s.includes(q)) ||
        n.containers.some((c) => c.name.toLowerCase().includes(q)),
    );
  }, [networks, filter]);
  const chosen = rows.filter((r) => selected.includes(r.id));
  const removable = chosen.filter((n) => !n.builtin);

  const remove = async (targets: DockerNetwork[]) => {
    const names = targets.filter((n) => !n.builtin).map((n) => n.name);
    if (!names.length) return;
    setBusy(true);
    try {
      await runAction(
        (confirmed) =>
          dockerApi.networkAction(sessionId, { type: 'remove', names }, sudo, confirmed),
        t('docker.n.removed'),
      );
      list.reload();
    } finally {
      setBusy(false);
    }
  };

  const menu = (targets: DockerNetwork[]): CtxItem[] => {
    if (!targets.length) return [];
    const one = targets.length === 1 ? targets[0]! : null;
    return [
      one &&
        one.driver !== 'host' &&
        one.driver !== 'null' && {
          label: t('docker.n.connect'),
          action: () => setDialog({ kind: 'connect', n: one }),
        },
      one &&
        one.containers.length > 0 && {
          label: t('docker.n.disconnect'),
          action: () => setDialog({ kind: 'disconnect', n: one }),
        },
      one && { label: t('docker.inspect'), action: () => setDialog({ kind: 'inspect', n: one }) },
      targets.some((n) => !n.builtin) && 'separator',
      targets.some((n) => !n.builtin) && {
        label: t('docker.n.remove'),
        action: () => void remove(targets),
      },
    ];
  };

  const columns = useMemo<DataTableColumn<DockerNetwork>[]>(
    () => [
      {
        id: 'name',
        header: t('docker.n.name'),
        width: 220,
        grow: true,
        sortValue: (n) => n.name,
        cell: (n) => (
          <span className="truncate">
            {n.name}
            {n.builtin && (
              <span className="ml-2 text-caption text-muted-foreground">
                {t('docker.n.builtin')}
              </span>
            )}
            {n.internal && (
              <span className="ml-2 text-caption text-muted-foreground">
                {t('docker.n.internal')}
              </span>
            )}
          </span>
        ),
      },
      {
        id: 'driver',
        header: t('docker.n.driver'),
        width: 90,
        sortValue: (n) => n.driver,
        cell: (n) => n.driver,
      },
      {
        id: 'subnet',
        header: t('docker.n.subnet'),
        width: 160,
        selectable: true,
        cellTitle: (n) => n.subnets.join(', '),
        cell: (n) => n.subnets.join(', ') || DASH,
      },
      {
        id: 'gateway',
        header: t('docker.n.gateway'),
        width: 130,
        optional: true,
        selectable: true,
        cell: (n) => n.gateways.join(', ') || DASH,
      },
      {
        id: 'containers',
        header: t('docker.n.containers'),
        width: 260,
        sortValue: (n) => n.containers.length,
        cellTitle: (n) => n.containers.map((c) => `${c.name} ${c.ipv4}`).join('\n'),
        cell: (n) =>
          n.containers.length ? (
            <span className="truncate">
              {n.containers.map((c) => (c.ipv4 ? `${c.name} (${c.ipv4})` : c.name)).join(', ')}
            </span>
          ) : (
            DASH
          ),
      },
      {
        id: 'scope',
        header: t('docker.n.scope'),
        width: 80,
        optional: true,
        defaultHidden: true,
        cell: (n) => n.scope,
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 130,
        optional: true,
        cell: (n) => n.composeProject ?? DASH,
      },
    ],
    [],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  const one = chosen.length === 1 ? chosen[0]! : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <Input
          size="sm"
          className="w-56"
          type="search"
          aria-label={t('docker.filter')}
          placeholder={t('docker.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button size="sm" icon={<Plus size={16} />} onClick={() => setDialog({ kind: 'create' })}>
          {t('docker.n.create')}
        </Button>
        <IconButton
          label={t('docker.n.connect')}
          icon={<Link2 size={16} />}
          disabled={!one || one.driver === 'host' || one.driver === 'null'}
          onClick={() => one && setDialog({ kind: 'connect', n: one })}
        />
        <IconButton
          label={t('docker.n.disconnect')}
          icon={<Unlink size={16} />}
          disabled={!one || !one.containers.length}
          onClick={() => one && setDialog({ kind: 'disconnect', n: one })}
        />
        <IconButton
          label={t('docker.inspect')}
          icon={<FileSearch size={16} />}
          disabled={!one}
          onClick={() => one && setDialog({ kind: 'inspect', n: one })}
        />
        <IconButton
          label={t('docker.n.remove')}
          icon={<Trash2 size={16} />}
          disabled={busy || !removable.length}
          onClick={() => void remove(chosen)}
        />
        <Button
          size="sm"
          className="ml-auto"
          icon={<RefreshCw size={16} className={list.loading ? 'animate-spin' : undefined} />}
          onClick={list.reload}
        >
          {t('caps.refresh')}
        </Button>
      </div>
      <DataTable<DockerNetwork>
        className="min-h-0 flex-1"
        label={t('docker.tab.networks')}
        tableId="docker.networks"
        rows={rows}
        columns={columns}
        getRowId={(n) => n.id}
        selected={selected}
        onSelectionChange={(s) => setSelected(s)}
        onActivate={(r) => r[0] && setDialog({ kind: 'inspect', n: r[0] })}
        contextMenu={menu}
        typeahead={(n) => n.name}
        defaultSort={{ column: 'name', direction: 'asc' }}
        empty={
          <p className="p-4 text-sm text-muted-foreground">
            {list.loading ? t('live.loading') : t('docker.n.none')}
          </p>
        }
      />
      {dialog?.kind === 'create' && (
        <CreateNetworkDialog
          onClose={() => setDialog(null)}
          onCreate={async (v) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.networkAction(sessionId, { type: 'create', ...v }, sudo, confirmed),
              t('docker.n.created'),
            );
            list.reload();
            return ok;
          }}
        />
      )}
      {dialog?.kind === 'connect' && (
        <MemberDialog
          title={`${t('docker.n.connect')}: ${dialog.n.name}`}
          submit={t('docker.n.connectRun')}
          options={containers
            .filter(
              (c) => !dialog.n.containers.some((m) => c.id.startsWith(m.id) || m.name === c.name),
            )
            .map((c) => ({ value: c.name, label: c.name }))}
          onClose={() => setDialog(null)}
          onSubmit={async (container) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.networkAction(
                  sessionId,
                  { type: 'connect', network: dialog.n.name, container },
                  sudo,
                  confirmed,
                ),
              t('docker.n.connected'),
            );
            list.reload();
            return ok;
          }}
        />
      )}
      {dialog?.kind === 'disconnect' && (
        <MemberDialog
          title={`${t('docker.n.disconnect')}: ${dialog.n.name}`}
          submit={t('docker.n.disconnectRun')}
          options={dialog.n.containers.map((c) => ({ value: c.name, label: c.name }))}
          onClose={() => setDialog(null)}
          onSubmit={async (container) => {
            const ok = await runAction(
              (confirmed) =>
                dockerApi.networkAction(
                  sessionId,
                  { type: 'disconnect', network: dialog.n.name, container, force: false },
                  sudo,
                  confirmed,
                ),
              t('docker.n.disconnected'),
            );
            list.reload();
            return ok;
          }}
        />
      )}
      {dialog?.kind === 'inspect' && (
        <InspectDialog
          sessionId={sessionId}
          sudo={sudo}
          kind="network"
          name={dialog.n.id}
          title={dialog.n.name}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function CreateNetworkDialog({
  onCreate,
  onClose,
}: {
  onCreate: (v: {
    name: string;
    driver: string | null;
    subnet: string | null;
    gateway: string | null;
    internal: boolean;
  }) => Promise<boolean>;
  onClose: () => void;
}) {
  const [internal, setInternal] = useState(false);
  return (
    <PromptDialog
      title={t('docker.n.create')}
      submit={t('docker.n.createRun')}
      description={
        <label className="mt-1 flex items-center gap-2">
          <Checkbox checked={internal} onCheckedChange={(v) => setInternal(v === true)} />
          {t('docker.n.internalHint')}
        </label>
      }
      fields={[
        { id: 'name', label: t('docker.n.name'), check: validName },
        {
          id: 'driver',
          label: t('docker.n.driver'),
          placeholder: 'bridge',
          optional: true,
          check: validName,
        },
        {
          id: 'subnet',
          label: t('docker.n.subnet'),
          placeholder: '10.20.0.0/16',
          optional: true,
          check: validCidr,
        },
        {
          id: 'gateway',
          label: t('docker.n.gateway'),
          placeholder: '10.20.0.1',
          optional: true,
          check: validIp,
        },
      ]}
      onSubmit={(v) =>
        onCreate({
          name: v.name!,
          driver: v.driver || null,
          subnet: v.subnet || null,
          gateway: v.gateway || null,
          internal,
        })
      }
      onClose={onClose}
    />
  );
}

function MemberDialog({
  title,
  submit,
  options,
  onSubmit,
  onClose,
}: {
  title: string;
  submit: string;
  options: { value: string; label: string }[];
  onSubmit: (container: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(options[0]?.value ?? '');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: submit,
            disabled: !value,
            busy,
            onClick: () => {
              setBusy(true);
              void onSubmit(value)
                .then((ok) => ok && onClose())
                .finally(() => setBusy(false));
            },
          }}
          cancel={onClose}
        />
      }
    >
      {options.length ? (
        <Field label={t('docker.n.container')}>
          {(id) => <Choice id={id} value={value} onChange={setValue} options={options} />}
        </Field>
      ) : (
        <p className="text-sm text-muted-foreground">{t('docker.n.noCandidates')}</p>
      )}
    </Dialog>
  );
}
