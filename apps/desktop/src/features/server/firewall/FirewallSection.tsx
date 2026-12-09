import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  BrickWallShield,
  Download,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  FirewallBackend,
  FirewallChange,
  FirewallOverview,
  FirewallRule,
  FirewallRules,
  SshContext,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import type { CtxItem } from '../../../app/contextMenu';
import { saveFile } from '../../../ipc/dialog';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { LoadingState } from '../../../shared/ui/loading-state';
import { Panel, PanelLayout, PanelSection } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { TableSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarSpacer,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import type { SectionViewProps } from '../sections';
import { SudoControl } from '../sudo/SudoControl';
import { useSudo } from '../sudo/sudo';
import { firewallApi } from './api';
import {
  ACTION_KEY,
  BACKEND_LABEL,
  DIRECTION_KEY,
  describeRule,
  editable,
  effectOf,
  emptySpec,
  OUTCOME_KEY,
  placeOf,
  specOf,
  sshTouch,
  type Effect,
  type SshTouch,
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

/** Which rules the table shows: all, the allowing ones, the blocking ones. */
type EffectFilter = 'all' | 'allow' | 'block';

const EFFECT_STATUS: Record<Effect, Status> = {
  allow: 'ok',
  block: 'error',
  limit: 'warning',
  other: 'unknown',
};

/** The «SSH» mark of a rule that bears on the current connection. */
function SshMark({ touch }: { touch: SshTouch }) {
  if (!touch) return null;
  const block = touch.effect === 'block';
  return (
    <Badge variant={block ? 'destructive' : touch.effect === 'limit' ? 'warning' : 'success'}>
      {block ? (
        <ShieldAlert aria-hidden className="size-(--icon-sm)" />
      ) : (
        <ShieldCheck aria-hidden className="size-(--icon-sm)" />
      )}
      SSH
    </Badge>
  );
}

function sshTitle(touch: SshTouch): string | undefined {
  if (!touch) return undefined;
  const key =
    touch.effect === 'block'
      ? 'ui3.security.fw.ssh.blocks'
      : touch.effect === 'limit'
        ? 'ui3.security.fw.ssh.limits'
        : 'ui3.security.fw.ssh.allows';
  return t(key) + (touch.sure ? '' : ` ${t('ui3.security.fw.ssh.maybe')}`);
}

function columns(ssh: SshContext): DataTableColumn<FirewallRule>[] {
  const dash = (v: string | null) => v ?? '—';
  return [
    {
      id: 'position',
      header: t('fw.col.position'),
      width: 48,
      align: 'end',
      pinned: true,
      sortValue: (r) => r.position,
      filterValue: () => '',
      cell: (r) => r.position,
    },
    {
      id: 'action',
      header: t('fw.col.action'),
      width: 120,
      pinned: true,
      sortValue: (r) => r.action,
      filterValue: (r) => t(ACTION_KEY[r.action]),
      cellTitle: (r) => r.actionDetail ?? undefined,
      cell: (r) => (
        <StatusIndicator
          status={EFFECT_STATUS[effectOf(r.action)]}
          label={t(ACTION_KEY[r.action])}
          tone
        />
      ),
    },
    {
      id: 'ssh',
      header: 'SSH',
      width: 72,
      sortValue: (r) => {
        const x = sshTouch(r, ssh);
        return x ? (x.effect === 'block' ? 0 : 1) : 2;
      },
      filterValue: (r) => (sshTouch(r, ssh) ? 'ssh' : ''),
      cellTitle: (r) => sshTitle(sshTouch(r, ssh)),
      cell: (r) => <SshMark touch={sshTouch(r, ssh)} />,
    },
    {
      id: 'description',
      header: t('ui3.security.fw.col.description'),
      width: 280,
      grow: 1,
      maxWidth: 560,
      sortValue: (r) => describeRule(r, t),
      cell: (r) => describeRule(r, t),
    },
    {
      id: 'direction',
      header: t('fw.col.direction'),
      width: 100,
      optional: true,
      sortValue: (r) => r.direction,
      cell: (r) => t(DIRECTION_KEY[r.direction]),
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
      maxWidth: 240,
      className: 'font-mono text-mono',
      selectable: true,
      sortValue: (r) => r.ports ?? '',
      cell: (r) => dash(r.ports),
    },
    {
      id: 'source',
      header: t('fw.col.source'),
      width: 150,
      maxWidth: 280,
      className: 'font-mono text-mono',
      selectable: true,
      sortValue: (r) => r.source ?? '',
      cell: (r) => r.source ?? t('fw.anywhere'),
    },
    {
      id: 'destination',
      header: t('fw.col.destination'),
      width: 140,
      maxWidth: 280,
      optional: true,
      className: 'font-mono text-mono',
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
      maxWidth: 280,
      optional: true,
      sortValue: placeOf,
      cell: (r) => placeOf(r) || '—',
    },
    {
      id: 'comment',
      header: t('fw.col.comment'),
      width: 160,
      grow: 0.5,
      maxWidth: 320,
      optional: true,
      sortValue: (r) => r.comment ?? '',
      cell: (r) => dash(r.comment),
    },
    {
      id: 'raw',
      header: t('fw.col.raw'),
      width: 320,
      maxWidth: 720,
      optional: true,
      defaultHidden: true,
      className: 'font-mono text-mono',
      selectable: true,
      sortValue: (r) => r.raw,
      cellTitle: (r) => r.raw,
      cell: (r) => r.raw,
    },
  ];
}

/**
 * The current SSH connection and the default policies: what every change is
 * weighed against. A compact card over the rules; tinted when the connection
 * is unknown (the lock-out checks cannot tell what would cut it).
 */
function SshStrip({ ssh, rules }: { ssh: SshContext; rules: FirewallRules | null }) {
  const known = !!(ssh.clientIp && ssh.serverPort);
  return (
    <Panel
      aria-label={t('ui3.security.fw.sshCard')}
      className={cn('shrink-0', !known && 'ring-warning/40')}
      bodyClassName={cn(
        'min-h-(--h-md) flex-row flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 text-body',
        !known && 'bg-warning/10',
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        {known ? (
          <ShieldCheck aria-hidden className="size-(--icon) shrink-0 text-success" />
        ) : (
          <ShieldAlert aria-hidden className="size-(--icon) shrink-0 text-warning" />
        )}
        <span className="min-w-0">
          {known
            ? t('fw.sshFrom', { client: ssh.clientIp!, port: ssh.serverPort! })
            : t('fw.sshUnknown')}
        </span>
      </span>
      {rules && (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="text-caption text-muted-foreground">{t('fw.policies')}:</span>
          {rules.policies.length === 0 && <span className="text-subtle-foreground">—</span>}
          {rules.policies.map((p) => (
            <Badge
              key={p.name}
              variant={/deny|drop|reject/i.test(p.policy) ? 'destructive' : 'secondary'}
            >
              {p.name}: {p.policy}
            </Badge>
          ))}
        </span>
      )}
    </Panel>
  );
}

/** One rule in full: what it does, how it bears on SSH, its fields and raw text. */
function RuleDetails({
  rule,
  ssh,
  canEdit,
  onEdit,
  onDelete,
  onClose,
}: {
  rule: FirewallRule;
  ssh: SshContext;
  canEdit: boolean;
  onEdit: (() => void) | null;
  onDelete: () => void;
  onClose: () => void;
}) {
  const touch = sshTouch(rule, ssh);
  const effect = effectOf(rule.action);
  const field = (k: string, v: string | number | null) => (
    <div className="flex gap-2 text-body">
      <dt className="w-28 shrink-0 text-muted-foreground">{k}</dt>
      <dd className="min-w-0 flex-1 break-words select-text">{v ?? '—'}</dd>
    </div>
  );
  return (
    <Panel
      className="flex-1"
      aria-label={t('ui3.security.fw.details')}
      title={
        <StatusIndicator
          status={EFFECT_STATUS[effect]}
          label={`#${rule.position} · ${t(ACTION_KEY[rule.action])}`}
          tone
        />
      }
      actions={<IconButton label={t('sa.close')} icon={<X />} onClick={onClose} />}
      padded
      scroll
      bodyClassName="gap-3"
    >
      <p className="text-body">{describeRule(rule, t)}</p>
      {touch && (
        <p
          className={cn(
            'flex items-start gap-2 rounded-lg border px-3 py-2 text-body',
            touch.effect === 'block'
              ? 'border-destructive/40 bg-destructive/10'
              : 'border-border bg-card',
          )}
        >
          <SshMark touch={touch} />
          <span className="min-w-0 flex-1">{sshTitle(touch)}</span>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {onEdit && (
          <Button icon={<Pencil size={16} />} disabled={!canEdit} onClick={onEdit}>
            {t('fw.edit')}
          </Button>
        )}
        <Button
          variant="danger"
          icon={<Trash2 size={16} />}
          disabled={!canEdit}
          onClick={onDelete}
        >
          {t('fw.delete')}
        </Button>
      </div>
      {!rule.editable && (
        <p className="text-caption text-muted-foreground">{t('ui3.security.fw.notEditable')}</p>
      )}
      <dl className="flex flex-col gap-1">
        {field(t('fw.col.direction'), t(DIRECTION_KEY[rule.direction]))}
        {field(t('fw.col.protocol'), rule.protocol ?? t('fw.any'))}
        {field(t('fw.col.ports'), rule.ports)}
        {field(t('fw.col.source'), rule.source ?? t('fw.anywhere'))}
        {field(t('fw.col.destination'), rule.destination)}
        {field(t('fw.col.interface'), rule.interface)}
        {field(t('fw.col.chain'), placeOf(rule) || null)}
        {field(t('ui3.security.fw.family'), rule.family ?? t('ui3.security.fw.familyBoth'))}
        {field(t('fw.col.comment'), rule.comment)}
        {rule.actionDetail && field(t('ui3.security.fw.actionDetail'), rule.actionDetail)}
      </dl>
      <PanelSection title={t('fw.col.raw')}>
        <pre className="overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap select-text">
          {rule.raw}
        </pre>
      </PanelSection>
    </Panel>
  );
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
  const [focused, setFocused] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [effect, setEffect] = useState<EffectFilter>('all');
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
      setFocused(ids[0] ?? null);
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
  const ssh = overview?.ssh ?? NO_SSH;
  const sshKey = `${ssh.clientIp}|${ssh.serverPort}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuilt only when the SSH endpoint changes
  const cols = useMemo(() => columns(ssh), [sshKey]);
  const canEdit = !!rules && editable(rules) && !pending;
  const editTarget = (r: FirewallRule): EditorTarget | null =>
    backend && r.editable ? { kind: 'replace', ruleId: r.id, spec: specOf(r, backend) } : null;
  const deleteTarget = (r: FirewallRule): EditorTarget => ({
    kind: 'delete',
    ruleId: r.id,
    raw: r.raw,
    rule: r,
  });
  const menu = (rows: FirewallRule[]): readonly CtxItem[] => {
    const r = rows[0];
    if (!r || !rules || !backend) return [];
    const one = canEdit && rows.length === 1;
    const edit = editTarget(r);
    return [
      one &&
        edit && {
          label: t('fw.edit'),
          action: () => setEditor(edit),
        },
      one && 'separator',
      one && {
        label: t('fw.delete'),
        action: () => setEditor(deleteTarget(r)),
      },
    ];
  };
  const shownRules = useMemo(() => {
    const all = rules?.rules ?? [];
    if (effect === 'all') return all;
    return all.filter((r) => {
      const e = effectOf(r.action);
      return effect === 'allow' ? e === 'allow' || e === 'limit' : e === 'block';
    });
  }, [rules, effect]);
  const counts = useMemo(() => {
    const all = rules?.rules ?? [];
    const block = all.filter((r) => effectOf(r.action) === 'block').length;
    const allow = all.filter((r) => {
      const e = effectOf(r.action);
      return e === 'allow' || e === 'limit';
    }).length;
    return { all: all.length, allow, block };
  }, [rules]);
  // The details follow the selection: shown while a rule is selected, gone when none is.
  const currentId =
    selected.length === 0 ? null : focused && selected.includes(focused) ? focused : selected[0]!;
  const current = (currentId && rules?.rules.find((r) => r.id === currentId)) || null;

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
      <PanelLayout>
        <Panel className="flex-1">
          <ErrorState
            title={t('fw.detectFailed')}
            message={overviewError}
            onRetry={() => void loadOverview()}
            retryLabel={t('fw.refresh')}
          />
        </Panel>
      </PanelLayout>
    );
  }
  if (!overview) {
    return (
      <PanelLayout>
        {/* The shape of the rules card while the tools are detected (UI v4). */}
        <Panel className="flex-1" title={t('ui3.security.fw.rulesBar')}>
          <LoadingState variant="inline" label={t('fw.detecting')} className="px-(--pad-x) py-2" />
          <TableSkeleton columns={RULE_SKELETON} />
        </Panel>
      </PanelLayout>
    );
  }
  if (overview.backends.length === 0 || !backend) {
    return (
      <PanelLayout>
        <Panel className="flex-1">
          <EmptyState
            icon={<BrickWallShield />}
            title={t('fw.noTools')}
            description={t('fw.noToolsHint')}
          />
        </Panel>
      </PanelLayout>
    );
  }

  const managedByOther =
    overview.managing && overview.managing !== backend ? overview.managing : null;
  const info = overview.backends.find((b) => b.backend === backend);
  const enabledNow = rules ? rules.enabled : (info?.active ?? null);
  const actions: ToolbarAction[] = [
    {
      id: 'add',
      label: t('fw.add'),
      icon: <Plus />,
      variant: 'primary',
      pinned: true,
      disabled: !canEdit,
      onSelect: () => rules && setEditor({ kind: 'add', spec: emptySpec(backend, rules) }),
    },
    ...(backend === 'ufw' && rules
      ? [
          {
            id: 'toggle',
            label: rules.enabled ? t('fw.disable') : t('fw.enable'),
            icon: <Power />,
            variant: rules.enabled ? ('danger' as const) : ('secondary' as const),
            disabled: !canEdit,
            onSelect: () => setEditor({ kind: 'toggle', enabled: !rules.enabled }),
          },
        ]
      : []),
    {
      id: 'export',
      label: t('fw.export'),
      icon: <Download />,
      disabled: !rules,
      onSelect: () => void exportRules(),
    },
  ];

  const filtered = query.trim() !== '' || effect !== 'all';
  const rulesPanel = (
    <Panel
      className="flex-1"
      title={t('ui3.security.fw.rulesBar')}
      description={rules ? String(counts.all) : undefined}
      toolbar={
        state.status === 'error' ? undefined : (
          <Toolbar label={t('ui3.security.fw.rulesBar')} bordered={false}>
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder={t('ui3.security.fw.filter')}
              className="w-56 min-w-32 shrink"
            />
            <SegmentedTabs<EffectFilter>
              compact
              aria-label={t('ui3.security.fw.effectFilter')}
              value={effect}
              onChange={setEffect}
              items={[
                { value: 'all', label: t('ui3.security.fw.effect.all'), count: counts.all },
                { value: 'allow', label: t('ui3.security.fw.effect.allow'), count: counts.allow },
                { value: 'block', label: t('ui3.security.fw.effect.block'), count: counts.block },
              ]}
            />
            <ToolbarActions align="end" actions={actions} />
          </Toolbar>
        )
      }
    >
      {state.status === 'error' ? (
        <ErrorState
          title={state.code === 'firewall.denied' ? t('fw.denied') : t('fw.rulesFailed')}
          message={state.code === 'firewall.denied' ? t('fw.deniedHint') : undefined}
          details={state.code === 'firewall.denied' ? undefined : state.message}
          onRetry={refresh}
          retryLabel={t('fw.refresh')}
        />
      ) : (
        <DataTable
          className="min-h-0 flex-1"
          label={t('fw.title')}
          tableId={`firewall-${backend}`}
          rows={shownRules}
          columns={cols}
          getRowId={(r) => r.id}
          filterText={query}
          loading={state.status !== 'ready'}
          selected={selected}
          focused={focused}
          onSelectionChange={(next, f) => {
            setSelected(next);
            setFocused(f);
          }}
          onActivate={(rows) => {
            const r = rows[0];
            const edit = r && editTarget(r);
            if (canEdit && edit) setEditor(edit);
          }}
          onDelete={(rows) => {
            const r = rows[0];
            if (r && canEdit && rows.length === 1) setEditor(deleteTarget(r));
          }}
          contextMenu={menu}
          empty={
            filtered ? (
              <EmptyState
                title={t('ui4.net.fw.noMatch')}
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setQuery('');
                      setEffect('all');
                    }}
                  >
                    {t('ui4.net.resetFilter')}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={<BrickWallShield />}
                title={t('fw.noRules')}
                description={t('fw.noRulesHint')}
              />
            )
          }
        />
      )}
    </Panel>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('fw.title')}>
        <SegmentedTabs
          compact
          aria-label={t('fw.title')}
          value={backend}
          onChange={(b) => {
            setState({ status: 'loading' });
            setPicked(b);
            setSelected([]);
            setFocused(null);
          }}
          items={overview.backends.map((b) => ({
            value: b.backend,
            label:
              BACKEND_LABEL[b.backend] +
              (b.backend === overview.managing ? ` · ${t('fw.managing')}` : ''),
          }))}
        />
        {enabledNow !== null && (
          <StatusIndicator
            status={enabledNow ? 'ok' : 'stopped'}
            label={
              (enabledNow ? t('ui3.security.fw.on') : t('fw.inactive')) +
              (info?.version ? ` · ${info.version}` : '')
            }
            className="shrink-0 text-caption text-muted-foreground"
          />
        )}
        <ToolbarSpacer />
        <SudoControl sudo={sudo} />
        <IconButton label={t('fw.refresh')} icon={<RefreshCw />} onClick={refresh} />
      </Toolbar>
      <PanelLayout>
        <SshStrip ssh={overview.ssh} rules={rules} />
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
          <Notice tone="warn">
            {t('fw.managedByOther', { tool: BACKEND_LABEL[managedByOther] })}
          </Notice>
        )}
        {(backend === 'nftables' || backend === 'iptables') && rules && (
          <Notice>{t('fw.notPersistent')}</Notice>
        )}
        {backend === 'firewalld' && rules && !rules.enabled && (
          <Notice>{t('fw.firewalldRuntime')}</Notice>
        )}
        {rules?.truncated && <Notice tone="warn">{t('fw.truncated')}</Notice>}

        {/* The split stays mounted (the table keeps its scroll and focus); the
            details appear only while a rule is selected (ADR-0035 §8). */}
        <DetailsSplit
          direction="horizontal"
          id="firewall-rule-details"
          defaultSize={320}
          minSize={260}
          maxSize={560}
          minOtherSize={420}
          details={
            current ? (
              <RuleDetails
                key={current.id}
                rule={current}
                ssh={overview.ssh}
                canEdit={canEdit}
                onEdit={editTarget(current) ? () => setEditor(editTarget(current)) : null}
                onDelete={() => setEditor(deleteTarget(current))}
                onClose={() => {
                  setSelected([]);
                  setFocused(null);
                }}
              />
            ) : null
          }
        >
          {rulesPanel}
        </DetailsSplit>
      </PanelLayout>

      {editor && rules && (
        <RuleEditor
          sessionId={sessionId}
          backend={backend}
          rules={rules}
          target={editor}
          sudo={sudo.choice}
          ssh={overview.ssh}
          onClose={() => setEditor(null)}
          onApply={apply}
        />
      )}
    </div>
  );
}

const NO_SSH: SshContext = { clientIp: null, serverIp: null, serverPort: null };

/** The visible columns of the rules table (first load), as in `columns()`. */
const RULE_SKELETON = [
  { width: 48 },
  { width: 120 },
  { width: 72 },
  { grow: 1 },
  { width: 100 },
  { width: 80 },
  { width: 110 },
  { width: 150 },
];

/** A one-line note over the rules (why something differs, a warning). */
function Notice({ children, tone }: { children: ReactNode; tone?: 'warn' }) {
  return (
    <p
      role={tone === 'warn' ? 'note' : undefined}
      className={cn(
        'shrink-0 rounded-lg border px-3 py-2 text-body',
        tone === 'warn'
          ? 'border-warning/30 bg-warning/10'
          : 'border-border bg-card text-muted-foreground',
      )}
    >
      {children}
    </p>
  );
}
