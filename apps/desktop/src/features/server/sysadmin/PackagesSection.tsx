import { useMemo, useState } from 'react';
import {
  ArrowUpCircle,
  Download,
  History,
  Package,
  PackageCheck,
  RefreshCw,
  Search,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import type {
  PackageHistoryEntry,
  PackageInfo,
  PackageOverview,
  PackagePlan,
  PackageUpdate,
  PlanAction,
  PlanKind,
  Repository,
  SearchHit,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { DetailsSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { Panel, PanelLayout, PanelSection } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { ErrorState } from '../../../shared/ui/error-state';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { ToolbarSpacer } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { sysadminApi } from './api';
import {
  Detail,
  ErrorPanel,
  Notice,
  SudoControl,
  Toolbar,
  formatSize,
  sysErrorParts,
  runAction,
  useRemote,
  useServer,
} from './common';
// ── s7a: links ──
import { useIntent } from '../links/links';
// ── end s7a ──
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
// ── end s7c ──

type Tab = 'installed' | 'updates' | 'search' | 'repos' | 'history';

/**
 * Before the first answer the tabs draw their real toolbars and table headers over an
 * empty overview; the tables show skeleton rows (`loading`). `manager` is never shown
 * from it (the badge waits for the real answer).
 */
const NO_PACKAGES: PackageOverview = {
  manager: 'apt',
  installed: [],
  updates: [],
  updatesError: null,
  canRefresh: false,
  canUpgradeSelected: false,
  truncated: false,
};

interface Change {
  kind: PlanKind;
  packages: string[];
}

/**
 * Packages (ТЗ §18) over the server's own manager: installed, updates,
 * search, dependencies, repositories, history; every change is planned
 * first (the manager's dry run lists what it touches) and then confirmed.
 */
export default function PackagesSection({ sessionId, tabId }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('installed');
  const { caps, sudo, sudoKey } = useServer(sessionId);
  const data = useRemote(caps ? `${sessionId}|${sudoKey}` : null, () =>
    sysadminApi.packages(sessionId, sudo),
  );
  const ov = data.data;
  const view = ov ?? NO_PACKAGES;
  const [change, setChange] = useState<Change | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  // ── s7a: links ── a package (`apt install nginx` in the terminal …): its details
  useIntent(tabId, 'packages', (i) => {
    if (!i.name) return;
    setTab('installed');
    setDetails(i.name);
  });
  // ── end s7a ──
  const reload = () => void data.reload();
  const refresh = async () => {
    const r = await runAction((c) => sysadminApi.refresh(sessionId, sudo, c), t('pkg.refreshed'));
    if (r) reload();
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.packages')}>
        <SegmentedTabs<Tab>
          compact
          aria-label={t('section.packages')}
          value={tab}
          onChange={setTab}
          items={[
            { value: 'installed', label: t('pkg.tab.installed'), count: ov?.installed.length },
            { value: 'updates', label: t('pkg.tab.updates'), count: ov?.updates.length },
            { value: 'search', label: t('pkg.tab.search') },
            { value: 'repos', label: t('pkg.tab.repos') },
            { value: 'history', label: t('pkg.tab.history') },
          ]}
        />
        {ov && <Badge variant="secondary">{ov.manager}</Badge>}
        <ToolbarSpacer />
        <SudoControl sessionId={sessionId} />
        {ov?.canRefresh && (
          <Button
            icon={<Download size={16} />}
            onClick={() => void refresh()}
            title={t('pkg.refreshHint')}
          >
            {t('pkg.refresh')}
          </Button>
        )}
        <IconButton
          label={t('sa.refresh')}
          icon={<RefreshCw />}
          busy={data.status === 'loading'}
          onClick={reload}
        />
      </Toolbar>
      <PanelLayout>
        {data.status === 'error' && !ov ? (
          <Panel className="flex-1">
            <ErrorPanel error={data.error} onRetry={reload} />
          </Panel>
        ) : (
          <>
            {ov && data.status === 'error' && (
              <ErrorPanel variant="inline" error={data.error} onRetry={reload} />
            )}
            {ov?.truncated && (
              <Notice tone="warn" className="shrink-0">
                {t('sa.truncated')}
              </Notice>
            )}
            {/* The details follow the picked package: none picked — no pane. */}
            <DetailsSplit
              direction="horizontal"
              id="sysadmin-pkg-details"
              defaultSize={384}
              minSize={280}
              maxSize={560}
              minOtherSize={420}
              details={
                details && (
                  <DetailsPanel
                    key={details}
                    sessionId={sessionId}
                    name={details}
                    installed={view.installed.some((p) => p.name === details)}
                    onClose={() => setDetails(null)}
                    onChange={setChange}
                  />
                )
              }
            >
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-(--panel-gap)">
                {tab === 'installed' && (
                  <InstalledTab ov={view} loading={!ov} picked={details} onPick={setDetails} />
                )}
                {tab === 'updates' && (
                  <UpdatesTab ov={view} loading={!ov} onChange={setChange} onPick={setDetails} />
                )}
                {tab === 'search' && (
                  <SearchTab
                    sessionId={sessionId}
                    ov={view}
                    picked={details}
                    onPick={setDetails}
                    onChange={setChange}
                  />
                )}
                {tab === 'repos' && <ReposTab sessionId={sessionId} />}
                {tab === 'history' && <HistoryTab sessionId={sessionId} />}
              </div>
            </DetailsSplit>
          </>
        )}
      </PanelLayout>
      {change && ov && (
        <PlanDialog
          sessionId={sessionId}
          change={change}
          onClose={() => setChange(null)}
          onDone={() => {
            setChange(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function Filter({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <SearchInput
      value={value}
      onValueChange={onChange}
      placeholder={t('sa.filter')}
      className="w-64 shrink-0"
    />
  );
}

function InstalledTab({
  ov,
  loading,
  picked,
  onPick,
}: {
  ov: PackageOverview;
  /** The first load: skeleton rows under the real header. */
  loading: boolean;
  /** The package whose details are open (its rows show selected). */
  picked: string | null;
  onPick: (name: string | null) => void;
}) {
  const [filter, setFilter] = useState('');
  const columns = useMemo<DataTableColumn<PackageInfo>[]>(
    () => [
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 200,
        grow: 0.5,
        maxWidth: 320,
        pinned: true,
        selectable: true,
        cell: (p) => p.name,
        sortValue: (p) => p.name,
      },
      {
        id: 'version',
        header: t('pkg.col.version'),
        width: 180,
        maxWidth: 320,
        className: 'font-mono text-mono',
        cell: (p) => p.version,
        sortValue: (p) => p.version,
        filterValue: () => '',
        selectable: true,
      },
      {
        id: 'arch',
        header: t('pkg.col.arch'),
        width: 80,
        optional: true,
        cell: (p) => p.arch,
        sortValue: (p) => p.arch,
        filterValue: () => '',
      },
      {
        id: 'size',
        header: t('pkg.col.size'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (p) => formatSize(p.sizeKib) || '—',
        sortValue: (p) => p.sizeKib ?? -1,
        filterValue: () => '',
        descFirst: true,
      },
      {
        id: 'summary',
        header: t('pkg.col.summary'),
        width: 300,
        grow: 1,
        maxWidth: 720,
        cell: (p) => p.summary || <span className="text-subtle-foreground">—</span>,
        sortValue: (p) => p.summary,
      },
    ],
    [],
  );
  const selected = useMemo(
    () =>
      picked ? ov.installed.filter((p) => p.name === picked).map((p) => `${p.name}|${p.arch}`) : [],
    [ov.installed, picked],
  );
  return (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('pkg.tab.installed')} bordered={false}>
          <Filter value={filter} onChange={setFilter} />
        </Toolbar>
      }
    >
      <DataTable
        className="min-h-0 flex-1"
        label={t('pkg.tab.installed')}
        tableId="sysadmin-packages"
        rows={ov.installed}
        columns={columns}
        getRowId={(p) => `${p.name}|${p.arch}`}
        filterText={filter}
        selected={selected}
        onSelectionChange={(sel, focused) =>
          onPick(sel.length === 0 ? null : (focused ?? sel[0]!).split('|')[0]!)
        }
        typeahead={(p) => p.name}
        loading={loading}
        empty={
          filter ? (
            <EmptyState
              icon={<Package />}
              title={t('ui4.admin.noMatch')}
              action={
                <Button variant="secondary" onClick={() => setFilter('')}>
                  {t('ui4.admin.resetFilter')}
                </Button>
              }
            />
          ) : (
            <EmptyState icon={<Package />} title={t('ui4.admin.noData')} />
          )
        }
      />
    </Panel>
  );
}

function UpdatesTab({
  ov,
  loading,
  onChange,
  onPick,
}: {
  ov: PackageOverview;
  loading: boolean;
  onChange: (c: Change) => void;
  onPick: (name: string | null) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const columns = useMemo<DataTableColumn<PackageUpdate>[]>(
    () => [
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 200,
        grow: 0.5,
        maxWidth: 320,
        pinned: true,
        selectable: true,
        cell: (u) => u.name,
        sortValue: (u) => u.name,
      },
      {
        id: 'current',
        header: t('pkg.col.current'),
        width: 180,
        maxWidth: 320,
        className: 'font-mono text-mono',
        cell: (u) => u.current ?? '—',
        sortValue: (u) => u.current ?? '',
      },
      {
        id: 'available',
        header: t('pkg.col.available'),
        width: 180,
        maxWidth: 320,
        className: 'font-mono text-mono',
        cell: (u) => u.available,
        sortValue: (u) => u.available,
      },
      {
        id: 'repo',
        header: t('pkg.col.repo'),
        width: 160,
        grow: 0.5,
        maxWidth: 360,
        cell: (u) => u.repo || '—',
        sortValue: (u) => u.repo,
      },
    ],
    [],
  );
  return (
    <>
      {ov.updatesError && (
        <Notice tone="warn" className="shrink-0">
          {t('pkg.updatesUnknown', { error: ov.updatesError })}
        </Notice>
      )}
      <Panel
        className="flex-1"
        toolbar={
          <Toolbar label={t('pkg.tab.updates')} bordered={false}>
            {!ov.updatesError && !loading && (
              <span className="truncate text-body text-muted-foreground">
                {ov.updates.length === 0
                  ? t('pkg.upToDate')
                  : t('pkg.updatesCount', { n: ov.updates.length })}
              </span>
            )}
            <ToolbarSpacer />
            <Button
              variant="primary"
              disabled={loading || (ov.updates.length === 0 && !ov.updatesError)}
              icon={<ArrowUpCircle size={16} />}
              onClick={() => onChange({ kind: 'upgrade', packages: [] })}
            >
              {t('pkg.upgradeAll')}
            </Button>
            {ov.canUpgradeSelected && (
              <Button
                disabled={selected.length === 0}
                icon={<ArrowUpCircle size={16} />}
                onClick={() =>
                  onChange({ kind: 'upgrade', packages: selected.map((s) => s.split('|')[0]!) })
                }
              >
                {t('pkg.upgradeSelected', { n: selected.length })}
              </Button>
            )}
          </Toolbar>
        }
      >
        <DataTable
          className="min-h-0 flex-1"
          label={t('pkg.tab.updates')}
          tableId="sysadmin-updates"
          rows={ov.updates}
          columns={columns}
          getRowId={(u) => `${u.name}|${u.arch}`}
          selected={selected}
          onSelectionChange={(s, focused) => {
            setSelected(s);
            if (s.length === 0) onPick(null);
            else if (focused && s.includes(focused)) onPick(focused.split('|')[0]!);
          }}
          typeahead={(u) => u.name}
          loading={loading}
          empty={<EmptyState icon={<PackageCheck />} title={t('pkg.upToDate')} />}
        />
      </Panel>
    </>
  );
}

function SearchTab({
  sessionId,
  ov,
  picked,
  onPick,
  onChange,
}: {
  sessionId: string;
  ov: PackageOverview;
  picked: string | null;
  onPick: (name: string | null) => void;
  onChange: (c: Change) => void;
}) {
  const { sudo, sudoKey } = useServer(sessionId);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const hits = useRemote(query ? `${sessionId}|${query}|${sudoKey}` : null, () =>
    sysadminApi.search(sessionId, query, sudo),
  );
  const installed = useMemo(() => new Set(ov.installed.map((p) => p.name)), [ov]);
  const columns = useMemo<DataTableColumn<SearchHit>[]>(
    () => [
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 220,
        grow: 0.5,
        maxWidth: 360,
        pinned: true,
        cell: (h) => (
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{h.name}</span>
            {installed.has(h.name) && (
              <Badge variant="secondary" className="shrink-0">
                {t('pkg.installedBadge')}
              </Badge>
            )}
          </span>
        ),
        sortValue: (h) => h.name,
        cellTitle: (h) => h.name,
      },
      {
        id: 'version',
        header: t('pkg.col.version'),
        width: 160,
        maxWidth: 320,
        className: 'font-mono text-mono',
        cell: (h) => h.version ?? '—',
        sortValue: (h) => h.version ?? '',
      },
      {
        id: 'summary',
        header: t('pkg.col.summary'),
        width: 300,
        grow: 1,
        maxWidth: 720,
        cell: (h) => h.summary || '—',
        sortValue: (h) => h.summary,
      },
      {
        id: 'install',
        header: '',
        width: 44,
        resizable: false,
        cell: (h) =>
          installed.has(h.name) ? null : (
            <IconButton
              label={t('pkg.install')}
              icon={<Download />}
              onClick={() => onChange({ kind: 'install', packages: [h.name] })}
            />
          ),
      },
    ],
    [installed, onChange],
  );
  return (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('pkg.tab.search')} bordered={false}>
          <form
            className="flex w-full max-w-xl items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const q = input.trim();
              if (q === query) void hits.reload();
              else setQuery(q);
            }}
          >
            <SearchInput
              className="min-w-0 flex-1"
              placeholder={t('pkg.searchPlaceholder')}
              aria-label={t('pkg.tab.search')}
              value={input}
              onValueChange={setInput}
            />
            <Button
              type="submit"
              icon={<Search size={16} />}
              disabled={!input.trim() || input.trim().startsWith('-')}
              busy={query !== '' && hits.status === 'loading'}
            >
              {t('pkg.search')}
            </Button>
          </form>
        </Toolbar>
      }
    >
      {!query ? (
        <EmptyState
          icon={<Search />}
          title={t('pkg.tab.search')}
          description={t('pkg.searchHint')}
        />
      ) : hits.status === 'error' && !hits.data ? (
        <ErrorPanel error={hits.error} onRetry={() => void hits.reload()} />
      ) : (
        <DataTable
          className="min-h-0 flex-1"
          label={t('pkg.tab.search')}
          tableId="sysadmin-pkg-search"
          rows={hits.data ?? []}
          columns={columns}
          getRowId={(h) => h.name}
          loading={hits.status === 'loading'}
          selected={picked ? [picked] : []}
          onSelectionChange={(sel, focused) =>
            onPick(sel.length === 0 ? null : (focused ?? sel[0]!))
          }
          typeahead={(h) => h.name}
          empty={<EmptyState icon={<Search />} title={t('pkg.noHits')} />}
        />
      )}
    </Panel>
  );
}

function ReposTab({ sessionId }: { sessionId: string }) {
  const { sudo, sudoKey } = useServer(sessionId);
  const repos = useRemote(`${sessionId}|${sudoKey}`, () => sysadminApi.repos(sessionId, sudo));
  const columns = useMemo<DataTableColumn<Repository>[]>(
    () => [
      {
        id: 'id',
        header: t('pkg.col.repoId'),
        width: 180,
        grow: 0.5,
        maxWidth: 320,
        pinned: true,
        cell: (r) => r.id,
        sortValue: (r) => r.id,
      },
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 200,
        grow: 0.5,
        maxWidth: 360,
        cell: (r) => r.name || '—',
        sortValue: (r) => r.name,
      },
      {
        id: 'url',
        header: 'URL',
        width: 280,
        grow: 1,
        maxWidth: 640,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (r) => r.url,
        sortValue: (r) => r.url,
      },
      {
        id: 'enabled',
        header: t('pkg.col.enabled'),
        width: 110,
        cell: (r) => (
          <StatusIndicator
            status={r.enabled ? 'ok' : 'stopped'}
            label={r.enabled ? t('pkg.yes') : t('pkg.no')}
          />
        ),
        sortValue: (r) => (r.enabled ? 0 : 1),
      },
      {
        id: 'source',
        header: t('pkg.col.file'),
        width: 220,
        maxWidth: 400,
        optional: true,
        className: 'font-mono text-mono',
        cell: (r) => r.source,
        sortValue: (r) => r.source,
      },
    ],
    [],
  );
  return (
    <Panel className="flex-1">
      <DataTable
        className="min-h-0 flex-1"
        label={t('pkg.tab.repos')}
        tableId="sysadmin-repos"
        rows={repos.data ?? []}
        columns={columns}
        getRowId={(r) => `${r.source}|${r.id}|${r.url}`}
        loading={repos.status === 'loading'}
        error={repos.status === 'error' ? sysErrorParts(repos.error).message : null}
        errorDetails={repos.status === 'error' ? sysErrorParts(repos.error).details : undefined}
        onRetry={() => void repos.reload()}
        empty={<EmptyState icon={<Server />} title={t('pkg.noRepos')} />}
      />
    </Panel>
  );
}

function HistoryTab({ sessionId }: { sessionId: string }) {
  const { sudo, sudoKey } = useServer(sessionId);
  const hist = useRemote(`${sessionId}|${sudoKey}`, () => sysadminApi.history(sessionId, sudo));
  const columns = useMemo<DataTableColumn<PackageHistoryEntry>[]>(
    () => [
      {
        id: 'when',
        header: t('pkg.col.when'),
        width: 170,
        pinned: true,
        className: 'tabular-nums',
        cell: (h) => h.when,
        sortValue: (h) => h.when,
        descFirst: true,
      },
      {
        id: 'action',
        header: t('pkg.col.action'),
        width: 140,
        cell: (h) => h.action,
        sortValue: (h) => h.action,
      },
      {
        id: 'packages',
        header: t('pkg.col.packages'),
        width: 300,
        grow: 1,
        maxWidth: 640,
        sortValue: (h) => h.packages.length,
        filterValue: (h) => h.packages.join(' '),
        cell: (h) =>
          h.packages.length > 6
            ? `${h.packages.slice(0, 6).join(', ')} … (+${h.packages.length - 6})`
            : h.packages.join(', '),
        cellTitle: (h) => h.packages.join('\n'),
      },
      {
        id: 'command',
        header: t('pkg.col.command'),
        width: 260,
        grow: 0.5,
        maxWidth: 560,
        className: 'font-mono text-mono',
        cell: (h) => h.command ?? '—',
        cellTitle: (h) => h.command ?? undefined,
      },
    ],
    [],
  );
  if (hist.data && !hist.data.available) {
    return (
      <Panel className="flex-1">
        <EmptyState
          icon={<History />}
          title={t('pkg.tab.history')}
          description={t('pkg.noHistory')}
        />
      </Panel>
    );
  }
  return (
    <Panel className="flex-1">
      <DataTable
        className="min-h-0 flex-1"
        label={t('pkg.tab.history')}
        tableId="sysadmin-pkg-history"
        rows={hist.data?.entries ?? []}
        columns={columns}
        getRowId={(h) => `${h.when}|${h.action}|${h.packages.length}|${h.command ?? ''}`}
        loading={hist.status === 'loading'}
        error={hist.status === 'error' ? sysErrorParts(hist.error).message : null}
        errorDetails={hist.status === 'error' ? sysErrorParts(hist.error).details : undefined}
        onRetry={() => void hist.reload()}
        empty={<EmptyState icon={<History />} title={t('pkg.historyEmpty')} />}
      />
    </Panel>
  );
}

function DetailsPanel({
  sessionId,
  name,
  installed,
  onClose,
  onChange,
}: {
  sessionId: string;
  name: string;
  installed: boolean;
  onClose: () => void;
  onChange: (c: Change) => void;
}) {
  const { sudo, sudoKey } = useServer(sessionId);
  const d = useRemote(`${sessionId}|${name}|${sudoKey}`, () =>
    sysadminApi.details(sessionId, name, sudo),
  );
  return (
    <Panel
      className="flex-1"
      aria-label={name}
      title={name}
      actions={<IconButton label={t('sa.close')} icon={<X />} onClick={onClose} />}
      padded
      scroll
      bodyClassName="gap-3"
    >
      <div className="flex gap-2">
        {installed ? (
          <Button
            variant="danger"
            icon={<Trash2 size={16} />}
            onClick={() => onChange({ kind: 'remove', packages: [name] })}
          >
            {t('pkg.remove')}
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={<Download size={16} />}
            onClick={() => onChange({ kind: 'install', packages: [name] })}
          >
            {t('pkg.install')}
          </Button>
        )}
      </div>
      {d.status === 'error' ? (
        <ErrorPanel variant="inline" error={d.error} onRetry={() => void d.reload()} />
      ) : !d.data ? (
        <DetailsSkeleton rows={8} className="p-0" />
      ) : (
        <>
          <dl className="flex flex-col gap-1">
            {d.data.fields.map((f, i) => (
              <Detail key={`${f.key}${i}`} k={f.key}>
                <span className="whitespace-pre-wrap">{f.value}</span>
              </Detail>
            ))}
          </dl>
          <DepList title={t('pkg.depends')} items={d.data.depends} />
          <DepList title={t('pkg.requiredBy')} items={d.data.requiredBy} />
        </>
      )}
    </Panel>
  );
}

function DepList({ title, items }: { title: string; items: string[] }) {
  return (
    <PanelSection title={`${title} (${items.length})`}>
      {items.length === 0 ? (
        <p className="text-body text-subtle-foreground">—</p>
      ) : (
        <ul className="font-mono text-mono">
          {items.map((x) => (
            <li key={x} className="truncate" title={x}>
              {x}
            </li>
          ))}
        </ul>
      )}
    </PanelSection>
  );
}

const ACTION_ORDER: PlanAction[] = ['install', 'upgrade', 'downgrade', 'reinstall', 'remove'];

/** The dry run's result: what the change touches, before the confirmation (ТЗ §18). */
function PlanDialog({
  sessionId,
  change,
  onClose,
  onDone,
}: {
  sessionId: string;
  change: Change;
  onClose: () => void;
  onDone: () => void;
}) {
  const { sudo, sudoKey } = useServer(sessionId);
  const plan = useRemote(
    `${sessionId}|${change.kind}|${change.packages.join(' ')}|${sudoKey}`,
    () => sysadminApi.plan(sessionId, change.kind, change.packages, sudo),
  );
  const [busy, setBusy] = useState(false);
  const [raw, setRaw] = useState(false);
  const p: PackagePlan | undefined = plan.data;
  const title =
    change.kind === 'upgrade' && change.packages.length === 0
      ? t('pkg.plan.upgradeAll')
      : t(`pkg.plan.${change.kind}`, { list: change.packages.join(', ') });
  const go = async () => {
    setBusy(true);
    const r = await runAction(
      (c) => sysadminApi.change(sessionId, change.kind, change.packages, sudo, c),
      t('pkg.done'),
    );
    setBusy(false);
    if (r) {
      // ── s7c: «save as runbook» ──
      offerRunbookStep({
        command: `pkg.${change.kind}`,
        fields: change.packages.length ? { packages: change.packages } : {},
        sudo: sudo.mode !== 'none',
      });
      // ── end s7c ──
      onDone();
    }
  };
  const groups = ACTION_ORDER.map((a) => ({
    a,
    items: p?.items.filter((i) => i.action === a) ?? [],
  })).filter((g) => g.items.length > 0);
  return (
    <Dialog
      open
      width={600}
      title={title}
      description={t('pkg.plan.note')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('pkg.plan.continue'),
            destructive: change.kind !== 'install' || groups.some((g) => g.a === 'remove'),
            busy,
            disabled: !p || !!p.error || (p.items.length === 0 && change.kind !== 'upgrade'),
            onClick: () => void go(),
          }}
          cancel={onClose}
        />
      }
    >
      {plan.status === 'error' ? (
        <ErrorPanel variant="inline" error={plan.error} onRetry={() => void plan.reload()} />
      ) : !p ? (
        <div className="flex flex-col gap-2">
          <p className="text-body text-muted-foreground">{t('pkg.plan.running')}</p>
          <TextSkeleton lines={6} className="flex-none p-0" />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {p.error && <ErrorState variant="inline" title={t('sa.loadFailed')} details={p.error} />}
          {!p.error && p.items.length === 0 && <Notice>{t('pkg.plan.nothing')}</Notice>}
          {groups.map((g) => (
            <section key={g.a} aria-label={t(`pkg.action.${g.a}`)}>
              <h4 className="mb-1 text-label">
                {t(`pkg.action.${g.a}`)} ({g.items.length})
              </h4>
              <ul className="font-mono text-mono">
                {g.items.map((i) => (
                  <li key={`${i.name}|${i.version ?? ''}`}>
                    {i.name}
                    {i.version && <span className="text-muted-foreground"> {i.version}</span>}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {groups.some((g) => g.a === 'remove') && (
            <Notice tone="warn">{t('pkg.plan.removeWarn')}</Notice>
          )}
          <Button
            variant="ghost"
            className="self-start"
            aria-expanded={raw}
            onClick={() => setRaw((v) => !v)}
          >
            {raw ? t('pkg.plan.hideOutput') : t('pkg.plan.showOutput')}
          </Button>
          {raw && (
            <pre className="rounded-lg bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap select-text">
              {p.output}
            </pre>
          )}
        </div>
      )}
    </Dialog>
  );
}
