import { useMemo, useState } from 'react';
import {
  FileSearch,
  Link2,
  Network as NetworkIcon,
  PanelRight,
  Plus,
  RefreshCw,
  Trash2,
  Unlink,
} from 'lucide-react';
import type { DockerContainer, DockerNetwork, SudoChoice } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { InspectDialog } from './ContainersTab';
import {
  containerStatus,
  networkKind,
  validCidr,
  validIp,
  validName,
  type NetworkKind,
} from './model';
import {
  copyText,
  describeServerError,
  DetailsHeading,
  DetailsPanel,
  Fact,
  Facts,
  LoadError,
  nameList,
  PromptDialog,
  runAction,
  useViewFlag,
  type Loaded,
} from './shared';

type Dialog =
  | { kind: 'create' }
  | { kind: 'connect'; n: DockerNetwork }
  | { kind: 'disconnect'; n: DockerNetwork }
  | { kind: 'inspect'; n: DockerNetwork }
  | null;

const KIND_LABEL = {
  system: 'ui3.docker.n.kind.system',
  compose: 'ui3.docker.n.kind.compose',
  user: 'ui3.docker.n.kind.user',
} as const satisfies Record<NetworkKind, string>;

/** host / none: no container can be attached by hand. */
const attachable = (n: DockerNetwork) => n.driver !== 'host' && n.driver !== 'null';

/**
 * Networks (ТЗ §18): driver, subnet, gateway, attached containers, the
 * Compose project and the type — Docker's own networks (bridge, host, none)
 * set apart and never removable. Details list the attachments Docker
 * reports (no invented topology). Create, remove, connect, disconnect.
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
  const [details, setDetails] = useViewFlag('networks.details', true);
  const rows = useMemo(() => list.data ?? [], [list.data]);
  const chosen = rows.filter((r) => selected.includes(r.id));
  const removable = chosen.filter((n) => !n.builtin);

  const remove = async (targets: DockerNetwork[]) => {
    const own = targets.filter((n) => !n.builtin);
    if (!own.length) return;
    setBusy(true);
    try {
      await runAction(
        (confirmed) =>
          dockerApi.networkAction(
            sessionId,
            { type: 'remove', names: own.map((n) => n.name) },
            sudo,
            confirmed,
          ),
        t('docker.n.removed'),
        networkRemoveNotes(own),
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
        attachable(one) && {
          label: t('docker.n.connect'),
          action: () => setDialog({ kind: 'connect', n: one }),
        },
      one &&
        one.containers.length > 0 && {
          label: t('docker.n.disconnect'),
          action: () => setDialog({ kind: 'disconnect', n: one }),
        },
      one && { label: t('docker.inspect'), action: () => setDialog({ kind: 'inspect', n: one }) },
      one && { label: t('docker.c.copyId'), action: () => void copyText(one.id) },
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
        width: 180,
        grow: 1,
        maxWidth: 320,
        pinned: true,
        sortValue: (n) => n.name,
        cell: (n) => (
          <span className={cn('truncate', n.builtin && 'text-muted-foreground')}>{n.name}</span>
        ),
      },
      {
        id: 'type',
        header: t('ui3.docker.n.type'),
        width: 150,
        // System networks first, then Compose, then the hand-made ones.
        sortValue: (n) => ['system', 'compose', 'user'].indexOf(networkKind(n)),
        filterValue: (n) =>
          `${t(KIND_LABEL[networkKind(n)])} ${n.internal ? t('docker.n.internal') : ''}`,
        cell: (n) => {
          const kind = networkKind(n);
          return (
            <span className="flex min-w-0 items-center gap-1">
              <Badge
                variant={kind === 'system' ? 'secondary' : kind === 'compose' ? 'info' : 'outline'}
                className="shrink-0"
              >
                {t(KIND_LABEL[kind])}
              </Badge>
              {n.internal && (
                <Badge variant="outline" className="shrink-0">
                  {t('docker.n.internal')}
                </Badge>
              )}
            </span>
          );
        },
      },
      {
        id: 'driver',
        header: t('docker.n.driver'),
        width: 90,
        sortValue: (n) => n.driver,
        cell: (n) => n.driver || DASH,
      },
      {
        id: 'subnet',
        header: t('docker.n.subnet'),
        width: 150,
        grow: 0.3,
        maxWidth: 280,
        selectable: true,
        className: 'font-mono text-mono',
        sortValue: (n) => n.subnets.join(', '),
        cell: (n) => <span className="truncate">{n.subnets.join(', ') || DASH}</span>,
      },
      {
        id: 'gateway',
        header: t('docker.n.gateway'),
        width: 130,
        optional: true,
        selectable: true,
        className: 'font-mono text-mono',
        sortValue: (n) => n.gateways.join(', '),
        cell: (n) => <span className="truncate">{n.gateways.join(', ') || DASH}</span>,
      },
      {
        id: 'containers',
        header: t('docker.n.containers'),
        width: 200,
        grow: 0.4,
        maxWidth: 360,
        sortValue: (n) => n.containers.length,
        filterValue: (n) => n.containers.map((c) => c.name).join(' '),
        cellTitle: (n) =>
          n.containers.length
            ? n.containers.map((c) => (c.ipv4 ? `${c.name} ${c.ipv4}` : c.name)).join('\n')
            : undefined,
        cell: (n) =>
          n.containers.length ? (
            <span className="truncate">
              <span className="text-muted-foreground tabular-nums">{n.containers.length} · </span>
              {n.containers.map((c) => c.name).join(', ')}
            </span>
          ) : (
            DASH
          ),
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 130,
        optional: true,
        sortValue: (n) => n.composeProject ?? '',
        cell: (n) => n.composeProject ?? DASH,
      },
      {
        id: 'scope',
        header: t('docker.n.scope'),
        width: 80,
        optional: true,
        defaultHidden: true,
        cell: (n) => n.scope || DASH,
      },
      {
        id: 'ipv6',
        header: 'IPv6',
        width: 70,
        optional: true,
        defaultHidden: true,
        cell: (n) => (n.ipv6 ? t('ui3.docker.yes') : t('ui3.docker.no')),
      },
    ],
    [],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  const one = chosen.length === 1 ? chosen[0]! : null;
  const actions: ToolbarAction[] = [
    {
      id: 'create',
      label: t('docker.n.create'),
      icon: <Plus />,
      pinned: true,
      onSelect: () => setDialog({ kind: 'create' }),
    },
    {
      id: 'connect',
      label: t('docker.n.connect'),
      icon: <Link2 />,
      iconOnly: true,
      disabled: !one || !attachable(one),
      onSelect: () => one && setDialog({ kind: 'connect', n: one }),
    },
    {
      id: 'disconnect',
      label: t('docker.n.disconnect'),
      icon: <Unlink />,
      iconOnly: true,
      disabled: !one || !one.containers.length,
      onSelect: () => one && setDialog({ kind: 'disconnect', n: one }),
    },
    {
      id: 'inspect',
      label: t('docker.inspect'),
      icon: <FileSearch />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'inspect', n: one }),
    },
    {
      id: 'remove',
      label: t('docker.n.remove'),
      icon: <Trash2 />,
      iconOnly: true,
      variant: 'danger',
      separatorBefore: true,
      disabled: busy || !removable.length,
      onSelect: () => void remove(chosen),
    },
  ];

  const table = (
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
      onDelete={(r) => void remove(r)}
      contextMenu={menu}
      typeahead={(n) => n.name}
      defaultSort={{ column: 'name', direction: 'asc' }}
      filterText={filter}
      loading={list.loading}
      error={list.error ? describeServerError(list.error) : null}
      onRetry={list.reload}
      empty={
        <EmptyState
          icon={<NetworkIcon />}
          title={filter ? t('ui3.docker.noMatch') : t('docker.n.none')}
        />
      }
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('ui3.docker.n.toolbar')}>
        <SearchInput
          size="sm"
          className="w-56 shrink-0"
          aria-label={t('docker.filter')}
          placeholder={t('ui3.docker.n.filter')}
          value={filter}
          onValueChange={setFilter}
        />
        <ToolbarActions actions={actions} />
        <ToolbarGroup className="flex shrink-0 items-center gap-1">
          <IconButton
            label={t('ui3.docker.detailsPanel')}
            icon={<PanelRight />}
            pressed={details}
            onClick={() => setDetails(!details)}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          />
        </ToolbarGroup>
      </Toolbar>
      {details ? (
        <SplitPane
          direction="horizontal"
          id="docker.networks.details"
          primary="second"
          defaultSize={320}
          minSize={240}
          minOtherSize={360}
          label={t('ui3.docker.detailsPanel')}
          className="min-h-0 flex-1"
          firstClassName="flex flex-col"
          secondClassName="flex flex-col"
        >
          {table}
          {one ? (
            <NetworkDetails n={one} containers={containers} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col bg-card">
              <EmptyState
                icon={<PanelRight />}
                title={
                  chosen.length > 1
                    ? t('ui3.docker.n.many', { n: chosen.length })
                    : t('ui3.docker.n.pick')
                }
              />
            </div>
          )}
        </SplitPane>
      ) : (
        table
      )}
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
              [t('ui3.docker.n.note.connect', { container, network: dialog.n.name })],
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
              [t('ui3.docker.n.note.disconnect', { container, network: dialog.n.name })],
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

/** Removing networks: refused while containers are attached; Compose re-creates its own. */
export function networkRemoveNotes(targets: readonly DockerNetwork[]): string[] {
  const notes = [t('ui3.docker.n.note.remove', { names: nameList(targets.map((n) => n.name)) })];
  for (const n of targets) {
    if (n.containers.length) {
      notes.push(
        t('ui3.docker.n.note.inUse', {
          name: n.name,
          containers: nameList(n.containers.map((c) => c.name)),
        }),
      );
    }
    if (n.composeProject) {
      notes.push(t('ui3.docker.n.note.compose', { name: n.name, project: n.composeProject }));
    }
  }
  return notes;
}

/** A network's facts and its containers, as Docker reports them (no guessed links). */
function NetworkDetails({
  n,
  containers,
}: {
  n: DockerNetwork;
  containers: readonly DockerContainer[];
}) {
  const kind = networkKind(n);
  // Stopped containers configured for it: Docker lists only running members.
  const stopped = containers.filter(
    (c) =>
      c.state !== 'running' &&
      c.networks.includes(n.name) &&
      !n.containers.some((m) => m.name === c.name),
  );
  return (
    <DetailsPanel
      title={n.name}
      status={
        <div className="flex flex-wrap items-center gap-1">
          <Badge
            variant={kind === 'system' ? 'secondary' : kind === 'compose' ? 'info' : 'outline'}
          >
            {t(KIND_LABEL[kind])}
          </Badge>
          {n.internal && <Badge variant="outline">{t('docker.n.internal')}</Badge>}
        </div>
      }
    >
      {kind === 'system' && (
        <p className="text-caption text-muted-foreground">{t('ui3.docker.n.systemHint')}</p>
      )}
      <Facts>
        <Fact label="ID" mono>
          {n.id.slice(0, 12)}
        </Fact>
        <Fact label={t('docker.n.driver')}>{n.driver}</Fact>
        <Fact label={t('docker.n.scope')}>{n.scope}</Fact>
        <Fact label={t('docker.n.subnet')} mono>
          {n.subnets.join(', ')}
        </Fact>
        <Fact label={t('docker.n.gateway')} mono>
          {n.gateways.join(', ')}
        </Fact>
        <Fact label="IPv6">{n.ipv6 ? t('ui3.docker.yes') : t('ui3.docker.no')}</Fact>
        <Fact label={t('docker.c.compose')}>{n.composeProject}</Fact>
      </Facts>
      <section className="flex flex-col gap-1">
        <DetailsHeading>
          {t('ui3.docker.n.attached')} · {n.containers.length}
        </DetailsHeading>
        {n.containers.length ? (
          <ul className="flex flex-col gap-0.5">
            {n.containers.map((m) => (
              <li key={m.id || m.name} className="flex min-w-0 items-center gap-2 text-body">
                <StatusIndicator status="ok" title={t('ui3.docker.n.running')} />
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                <span className="shrink-0 font-mono text-mono text-muted-foreground">
                  {m.ipv4 || DASH}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-caption text-subtle-foreground">{DASH}</p>
        )}
        <p className="text-caption text-muted-foreground">{t('ui3.docker.n.runningOnly')}</p>
      </section>
      {stopped.length > 0 && (
        <section className="flex flex-col gap-1">
          <DetailsHeading>
            {t('ui3.docker.n.configured')} · {stopped.length}
          </DetailsHeading>
          <ul className="flex flex-col gap-0.5">
            {stopped.map((c) => (
              <li key={c.id} className="flex min-w-0 items-center gap-2 text-body">
                <StatusIndicator status={containerStatus(c.state, c.health)} title={c.status} />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <span className="shrink-0 truncate text-caption text-muted-foreground">
                  {c.status}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </DetailsPanel>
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
        <p className="text-body text-muted-foreground">{t('docker.n.noCandidates')}</p>
      )}
    </Dialog>
  );
}
