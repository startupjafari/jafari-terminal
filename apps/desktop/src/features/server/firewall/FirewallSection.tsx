import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrickWallShield, CircleSlash, Download, Plus, Power, RefreshCw } from 'lucide-react';
import type {
  FirewallBackend,
  FirewallChange,
  FirewallOverview,
  FirewallRule,
  FirewallRules,
} from '@jafari-terminal/shared-types';

import { Button, Spinner } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import type { CtxItem } from '../../../app/contextMenu';
import { saveFile } from '../../../ipc/dialog';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Skeleton } from '../../../shared/ui/skeleton';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import type { SectionViewProps } from '../sections';
import { SudoControl } from '../sudo/SudoControl';
import { useSudo } from '../sudo/sudo';
import { firewallApi } from './api';
import {
  ACTION_KEY,
  actionTone,
  BACKEND_LABEL,
  DIRECTION_KEY,
  editable,
  emptySpec,
  OUTCOME_KEY,
  placeOf,
  specOf,
} from './model';
import { RuleEditor, type EditorTarget } from './RuleEditor';
import { SafeChange, type Pending } from './SafeChange';
// ── s7a: links ──
import { useIntent, usePending } from '../links/links';
import { portCovered } from '../links/model';
// ── end s7a ──

type RulesState =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; rules: FirewallRules }
  | { status: 'error'; code: string; message: string };

function columns(): DataTableColumn<FirewallRule>[] {
  const dash = (v: string | null) => v ?? '—';
  return [
    {
      id: 'position',
      header: t('fw.col.position'),
      width: 48,
      align: 'end',
      sortValue: (r) => r.position,
      cell: (r) => r.position,
    },
    {
      id: 'direction',
      header: t('fw.col.direction'),
      width: 100,
      sortValue: (r) => r.direction,
      cell: (r) => t(DIRECTION_KEY[r.direction]),
    },
    {
      id: 'action',
      header: t('fw.col.action'),
      width: 110,
      sortValue: (r) => r.action,
      cellTitle: (r) => r.actionDetail ?? undefined,
      cell: (r) => <Badge variant={actionTone(r.action)}>{t(ACTION_KEY[r.action])}</Badge>,
    },
    {
      id: 'protocol',
      header: t('fw.col.protocol'),
      width: 80,
      sortValue: (r) => r.protocol ?? '',
      cell: (r) => r.protocol ?? t('fw.any'),
    },
    {
      id: 'ports',
      header: t('fw.col.ports'),
      width: 110,
      className: 'font-mono text-xs',
      selectable: true,
      sortValue: (r) => r.ports ?? '',
      cell: (r) => dash(r.ports),
    },
    {
      id: 'source',
      header: t('fw.col.source'),
      width: 150,
      className: 'font-mono text-xs',
      selectable: true,
      sortValue: (r) => r.source ?? '',
      cell: (r) => r.source ?? t('fw.anywhere'),
    },
    {
      id: 'destination',
      header: t('fw.col.destination'),
      width: 140,
      optional: true,
      className: 'font-mono text-xs',
      selectable: true,
      sortValue: (r) => r.destination ?? '',
      cell: (r) => dash(r.destination),
    },
    {
      id: 'interface',
      header: t('fw.col.interface'),
      width: 90,
      optional: true,
      sortValue: (r) => r.interface ?? '',
      cell: (r) => dash(r.interface),
    },
    {
      id: 'chain',
      header: t('fw.col.chain'),
      width: 150,
      optional: true,
      sortValue: placeOf,
      cell: (r) => placeOf(r) || '—',
    },
    {
      id: 'comment',
      header: t('fw.col.comment'),
      width: 160,
      grow: true,
      optional: true,
      sortValue: (r) => r.comment ?? '',
      cell: (r) => dash(r.comment),
    },
    {
      id: 'raw',
      header: t('fw.col.raw'),
      width: 320,
      optional: true,
      defaultHidden: true,
      className: 'font-mono text-xs',
      selectable: true,
      cellTitle: (r) => r.raw,
      cell: (r) => r.raw,
    },
  ];
}

/**
 * Firewall Manager (ТЗ §15): the server's firewall front-ends as tabs, the
 * rules as one table (direction, protocol, port, source, destination,
 * action, order), and changes that go through a review and roll back by
 * themselves unless confirmed in time.
 */
export default function FirewallSection({ sessionId, tabId }: SectionViewProps) {
  const sudo = useSudo(sessionId);
  const [overview, setOverview] = useState<FirewallOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [picked, setPicked] = useState<FirewallBackend | null>(null);
  const [state, setState] = useState<RulesState>({ status: 'idle' });
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const seq = useRef(0);

  const backend: FirewallBackend | null =
    picked ?? overview?.managing ?? overview?.backends[0]?.backend ?? null;

  const showOverview = useCallback((o: FirewallOverview) => {
    setOverviewError(null);
    setOverview(o);
    // A change left waiting (another window, a reconnect): keep counting.
    const w = o.pending;
    setPending((p) =>
      w
        ? (p ?? {
            token: w.token,
            deadlineLocal: Date.now() + Math.max(0, w.secondsLeft) * 1000,
            watchdog: null,
          })
        : null,
    );
  }, []);
  const loadOverview = useCallback(
    () =>
      firewallApi
        .overview(sessionId)
        .then(showOverview, (e: unknown) => setOverviewError(describeError(e))),
    [sessionId, showOverview],
  );

  const choice = sudo.choice;
  const loadRules = useCallback(() => {
    if (!backend) return Promise.resolve();
    const mine = ++seq.current;
    return firewallApi.rules(sessionId, backend, choice).then(
      (rules) => {
        if (mine === seq.current) setState({ status: 'ready', rules });
      },
      (e: unknown) => {
        if (mine !== seq.current) return;
        const err = toIpcError(e);
        setState({ status: 'error', code: err.code, message: describeError(e) });
      },
    );
    // The password is read at call time; re-reading on every keystroke is not wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, backend, choice.mode]);

  // State changes only when the answers arrive.
  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);
  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const refresh = () => {
    setState({ status: 'loading' });
    void loadOverview();
    void loadRules();
  };

  const apply = async (change: FirewallChange, seconds: number) => {
    if (!backend) return;
    const started = Date.now();
    const o = await runConfirmed((confirmed) =>
      firewallApi.apply(sessionId, backend, change, seconds, sudo.choice, confirmed),
    );
    if (!o) return;
    setEditor(null);
    const msg = t(OUTCOME_KEY[o.state]);
    if (o.state === 'applied' && o.token) {
      // The server armed its timer before answering: count from the request.
      setPending({ token: o.token, deadlineLocal: started + seconds * 1000, watchdog: o.watchdog });
      toast.info(msg);
    } else if (o.state === 'failed') {
      toast.error(o.output ? `${msg}\n${o.output}` : msg);
    } else {
      toast.info(msg);
    }
    refresh();
  };

  const rules = state.status === 'ready' ? state.rules : null;
  // ── s7a: links ── a port (from «Сеть», a process): the rules that cover it
  const pickPort = usePending<FirewallRules, number>(
    rules ? [rules] : null,
    () => true,
    (rs, port) => {
      const ids = rs.rules.filter((r) => portCovered(r.ports, port)).map((r) => r.id);
      setSelected(ids);
      toast.info(
        ids.length
          ? t('links.fw.matched', { port, n: ids.length })
          : t('links.fw.noRule', { port }),
      );
    },
  );
  useIntent(tabId, 'firewall', (i) => {
    if (i.port !== undefined) pickPort(i.port);
  });
  // ── end s7a ──
  const cols = useMemo(() => columns(), []);
  const canEdit = !!rules && editable(rules) && !pending;
  const menu = (rows: FirewallRule[]): readonly CtxItem[] => {
    const r = rows[0];
    if (!r || !rules || !backend) return [];
    const one = canEdit && rows.length === 1;
    return [
      one &&
        r.editable && {
          label: t('fw.edit'),
          action: () => setEditor({ kind: 'replace', ruleId: r.id, spec: specOf(r, backend) }),
        },
      one && {
        label: t('fw.delete'),
        action: () => setEditor({ kind: 'delete', ruleId: r.id, raw: r.raw }),
      },
    ];
  };

  const exportRules = async () => {
    if (!rules) return;
    const path = await saveFile({
      defaultPath: `firewall-${rules.backend}.txt`,
      filters: [{ name: 'Text', extensions: ['txt', 'rules', 'nft'] }],
    });
    if (!path) return;
    try {
      await firewallApi.exportLocal(rules.raw, path);
      toast.success(t('fw.exported', { path }));
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  if (overviewError && !overview) {
    return (
      <div className="flex h-full p-4">
        <EmptyState
          icon={<CircleSlash size={24} />}
          title={t('fw.detectFailed')}
          description={overviewError}
          action={
            <Button icon={<RefreshCw size={16} />} onClick={() => void loadOverview()}>
              {t('fw.refresh')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!overview) {
    return (
      <div className="flex flex-col gap-3 p-4" aria-busy="true">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          {t('fw.detecting')}
        </p>
        <Skeleton className="h-8" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (overview.backends.length === 0 || !backend) {
    return (
      <div className="flex h-full p-4">
        <EmptyState
          icon={<BrickWallShield size={24} />}
          title={t('fw.noTools')}
          description={t('fw.noToolsHint')}
        />
      </div>
    );
  }

  const managedByOther =
    overview.managing && overview.managing !== backend ? overview.managing : null;
  const ufwToggle =
    backend === 'ufw' && rules ? (
      <Button
        size="sm"
        icon={<Power size={16} />}
        disabled={!canEdit}
        onClick={() => setEditor({ kind: 'toggle', enabled: !rules.enabled })}
      >
        {rules.enabled ? t('fw.disable') : t('fw.enable')}
      </Button>
    ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedTabs
          compact
          aria-label={t('fw.title')}
          value={backend}
          onChange={(b) => {
            setState({ status: 'loading' });
            setPicked(b);
            setSelected([]);
          }}
          items={overview.backends.map((b) => ({
            value: b.backend,
            label:
              BACKEND_LABEL[b.backend] +
              (b.backend === overview.managing ? ` · ${t('fw.managing')}` : ''),
          }))}
        />
        <div className="flex-1" />
        <SudoControl sudo={sudo} />
        <Button size="sm" icon={<RefreshCw size={16} />} onClick={refresh}>
          {t('fw.refresh')}
        </Button>
      </div>

      <p className="text-caption text-muted-foreground">
        {overview.ssh.clientIp && overview.ssh.serverPort
          ? t('fw.sshFrom', { client: overview.ssh.clientIp, port: overview.ssh.serverPort })
          : t('fw.sshUnknown')}
      </p>

      {pending && (
        <SafeChange
          key={pending.token}
          sessionId={sessionId}
          pending={pending}
          sudo={sudo.choice}
          onDone={(s) => {
            setPending(null);
            if (s === 'expired') toast.info(t('fw.outcome.rolledBack'));
            refresh();
          }}
        />
      )}
      {managedByOther && (
        <p className="rounded-md bg-warning/15 p-2 text-caption">
          {t('fw.managedByOther', { tool: BACKEND_LABEL[managedByOther] })}
        </p>
      )}
      {(backend === 'nftables' || backend === 'iptables') && rules && (
        <p className="text-caption text-muted-foreground">{t('fw.notPersistent')}</p>
      )}
      {backend === 'firewalld' && rules && !rules.enabled && (
        <p className="rounded-md bg-muted p-2 text-caption">{t('fw.firewalldRuntime')}</p>
      )}

      {state.status === 'loading' || state.status === 'idle' ? (
        <div className="flex flex-col gap-2" aria-busy="true" aria-label={t('fw.loading')}>
          <Skeleton className="h-6" />
          <Skeleton className="h-48" />
        </div>
      ) : state.status === 'error' ? (
        <EmptyState
          icon={<CircleSlash size={24} />}
          title={state.code === 'firewall.denied' ? t('fw.denied') : t('fw.rulesFailed')}
          description={state.code === 'firewall.denied' ? t('fw.deniedHint') : state.message}
          action={
            <Button icon={<RefreshCw size={16} />} onClick={refresh}>
              {t('fw.refresh')}
            </Button>
          }
        />
      ) : (
        rules && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-caption text-muted-foreground">{t('fw.policies')}:</span>
              {rules.policies.length === 0 && <span className="text-caption">—</span>}
              {rules.policies.map((p) => (
                <Badge
                  key={p.name}
                  variant={/deny|drop|reject/i.test(p.policy) ? 'destructive' : 'secondary'}
                >
                  {p.name}: {p.policy}
                </Badge>
              ))}
              {backend === 'ufw' && !rules.enabled && (
                <Badge variant="warning">{t('fw.inactive')}</Badge>
              )}
              <div className="flex-1" />
              {ufwToggle}
              <Button size="sm" icon={<Download size={16} />} onClick={() => void exportRules()}>
                {t('fw.export')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={<Plus size={16} />}
                disabled={!canEdit}
                onClick={() => setEditor({ kind: 'add', spec: emptySpec(backend, rules) })}
              >
                {t('fw.add')}
              </Button>
            </div>
            {rules.truncated && (
              <p className="rounded-md bg-warning/15 p-2 text-caption">{t('fw.truncated')}</p>
            )}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-card ring-1 ring-border">
              <DataTable
                label={t('fw.title')}
                tableId={`firewall-${backend}`}
                rows={rules.rules}
                columns={cols}
                getRowId={(r) => r.id}
                selected={selected}
                onSelectionChange={(next) => setSelected(next)}
                onActivate={(rows) => {
                  const r = rows[0];
                  if (r && canEdit && r.editable)
                    setEditor({ kind: 'replace', ruleId: r.id, spec: specOf(r, backend) });
                }}
                onDelete={(rows) => {
                  const r = rows[0];
                  if (r && canEdit && rows.length === 1)
                    setEditor({ kind: 'delete', ruleId: r.id, raw: r.raw });
                }}
                contextMenu={menu}
                empty={
                  <EmptyState
                    icon={<BrickWallShield size={24} />}
                    title={t('fw.noRules')}
                    description={t('fw.noRulesHint')}
                  />
                }
              />
            </div>
          </>
        )
      )}

      {editor && rules && (
        <RuleEditor
          sessionId={sessionId}
          backend={backend}
          rules={rules}
          target={editor}
          sudo={sudo.choice}
          onClose={() => setEditor(null)}
          onApply={apply}
        />
      )}
    </div>
  );
}
