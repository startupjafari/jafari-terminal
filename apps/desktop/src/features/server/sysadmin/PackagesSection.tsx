import { useMemo, useState } from 'react';
import { ArrowUpCircle, Download, RefreshCw, Search, Trash2, X } from 'lucide-react';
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
import { TextInput } from '../../../components/Field';
import { ListSkeleton } from '../../../components/ListSkeleton';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import type { SectionViewProps } from '../sections';
import { sysadminApi } from './api';
import {
  Detail,
  ErrorPanel,
  Notice,
  SudoControl,
  Toolbar,
  describeSysError,
  formatSize,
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
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar>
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
        <div className="flex-1" />
        <SudoControl sessionId={sessionId} />
        {ov?.canRefresh && (
          <Button
            size="sm"
            icon={<Download size={16} />}
            onClick={() => void refresh()}
            title={t('pkg.refreshHint')}
          >
            {t('pkg.refresh')}
          </Button>
        )}
        <Button
          size="sm"
          icon={<RefreshCw size={16} />}
          busy={data.status === 'loading'}
          onClick={reload}
        >
          {t('sa.refresh')}
        </Button>
      </Toolbar>
      {data.status === 'error' && !ov ? (
        <ErrorPanel error={data.error} onRetry={reload} />
      ) : !ov ? (
        <div className="flex flex-col gap-2 p-4">
          <p className="text-sm text-muted-foreground">{t('pkg.loading')}</p>
          <ListSkeleton rows={8} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            {ov.truncated && (
              <div className="px-4 pt-2">
                <Notice tone="warn">{t('sa.truncated')}</Notice>
              </div>
            )}
            {tab === 'installed' && <InstalledTab ov={ov} onPick={setDetails} />}
            {tab === 'updates' && <UpdatesTab ov={ov} onChange={setChange} onPick={setDetails} />}
            {tab === 'search' && (
              <SearchTab sessionId={sessionId} ov={ov} onPick={setDetails} onChange={setChange} />
            )}
            {tab === 'repos' && <ReposTab sessionId={sessionId} />}
            {tab === 'history' && <HistoryTab sessionId={sessionId} />}
          </div>
          {details && (
            <DetailsPanel
              key={details}
              sessionId={sessionId}
              name={details}
              installed={ov.installed.some((p) => p.name === details)}
              onClose={() => setDetails(null)}
              onChange={setChange}
            />
          )}
        </div>
      )}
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
    <TextInput
      className="max-w-xs"
      placeholder={t('sa.filter')}
      aria-label={t('sa.filter')}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function InstalledTab({ ov, onPick }: { ov: PackageOverview; onPick: (name: string) => void }) {
  const [filter, setFilter] = useState('');
  const columns = useMemo<DataTableColumn<PackageInfo>[]>(
    () => [
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 220,
        cell: (p) => p.name,
        sortValue: (p) => p.name,
      },
      {
        id: 'version',
        header: t('pkg.col.version'),
        width: 180,
        cell: (p) => p.version,
        selectable: true,
      },
      { id: 'arch', header: t('pkg.col.arch'), width: 80, optional: true, cell: (p) => p.arch },
      {
        id: 'size',
        header: t('pkg.col.size'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (p) => formatSize(p.sizeKib),
        sortValue: (p) => p.sizeKib ?? 0,
        descFirst: true,
      },
      {
        id: 'summary',
        header: t('pkg.col.summary'),
        width: 300,
        grow: true,
        cell: (p) => p.summary,
        cellTitle: (p) => p.summary,
      },
    ],
    [],
  );
  const q = filter.trim().toLowerCase();
  const rows = q
    ? ov.installed.filter(
        (p) => p.name.toLowerCase().includes(q) || p.summary.toLowerCase().includes(q),
      )
    : ov.installed;
  return (
    <>
      <div className="px-4 py-2">
        <Filter value={filter} onChange={setFilter} />
      </div>
      <DataTable
        className="min-h-0 flex-1"
        label={t('pkg.tab.installed')}
        tableId="sysadmin-packages"
        rows={rows}
        columns={columns}
        getRowId={(p) => `${p.name}|${p.arch}`}
        onSelectionChange={(_, focused) => focused && onPick(focused.split('|')[0]!)}
        typeahead={(p) => p.name}
        empty={<p className="p-4 text-sm text-muted-foreground">{t('sa.nothing')}</p>}
      />
    </>
  );
}

function UpdatesTab({
  ov,
  onChange,
  onPick,
}: {
  ov: PackageOverview;
  onChange: (c: Change) => void;
  onPick: (name: string) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const columns = useMemo<DataTableColumn<PackageUpdate>[]>(
    () => [
      {
        id: 'name',
        header: t('pkg.col.name'),
        width: 220,
        cell: (u) => u.name,
        sortValue: (u) => u.name,
      },
      { id: 'current', header: t('pkg.col.current'), width: 180, cell: (u) => u.current ?? '—' },
      { id: 'available', header: t('pkg.col.available'), width: 180, cell: (u) => u.available },
      { id: 'repo', header: t('pkg.col.repo'), width: 160, grow: true, cell: (u) => u.repo },
    ],
    [],
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        {ov.updatesError ? (
          <Notice tone="warn">{t('pkg.updatesUnknown', { error: ov.updatesError })}</Notice>
        ) : (
          <span className="text-sm text-muted-foreground">
            {ov.updates.length === 0
              ? t('pkg.upToDate')
              : t('pkg.updatesCount', { n: ov.updates.length })}
          </span>
        )}
        <div className="flex-1" />
        {ov.canUpgradeSelected && (
          <Button
            size="sm"
            disabled={selected.length === 0}
            icon={<ArrowUpCircle size={16} />}
            onClick={() =>
              onChange({ kind: 'upgrade', packages: selected.map((s) => s.split('|')[0]!) })
            }
          >
            {t('pkg.upgradeSelected', { n: selected.length })}
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={ov.updates.length === 0 && !ov.updatesError}
          icon={<ArrowUpCircle size={16} />}
          onClick={() => onChange({ kind: 'upgrade', packages: [] })}
        >
          {t('pkg.upgradeAll')}
        </Button>
      </div>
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
          if (focused) onPick(focused.split('|')[0]!);
        }}
        typeahead={(u) => u.name}
        empty={<p className="p-4 text-sm text-muted-foreground">{t('pkg.upToDate')}</p>}
      />
    </>
  );
}

function SearchTab({
  sessionId,
  ov,
  onPick,
  onChange,
}: {
  sessionId: string;
  ov: PackageOverview;
  onPick: (name: string) => void;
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
        width: 240,
        cell: (h) => (
          <span>
            {h.name}
            {installed.has(h.name) && (
              <Badge variant="secondary" className="ml-2">
                {t('pkg.installedBadge')}
              </Badge>
            )}
          </span>
        ),
        sortValue: (h) => h.name,
      },
      { id: 'version', header: t('pkg.col.version'), width: 160, cell: (h) => h.version ?? '' },
      {
        id: 'summary',
        header: t('pkg.col.summary'),
        width: 300,
        grow: true,
        cell: (h) => h.summary,
        cellTitle: (h) => h.summary,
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
              icon={<Download size={16} />}
              onClick={() => onChange({ kind: 'install', packages: [h.name] })}
            />
          ),
      },
    ],
    [installed, onChange],
  );
  return (
    <>
      <form
        className="flex items-center gap-2 px-4 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          const q = input.trim();
          if (q === query) void hits.reload();
          else setQuery(q);
        }}
      >
        <TextInput
          className="max-w-sm"
          placeholder={t('pkg.searchPlaceholder')}
          aria-label={t('pkg.tab.search')}
          value={input}
          onChange={(e) => setInput(e.target.value)}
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
      {!query ? (
        <div className="px-4">
          <Notice>{t('pkg.searchHint')}</Notice>
        </div>
      ) : hits.status === 'error' ? (
        <ErrorPanel error={hits.error} onRetry={() => void hits.reload()} />
      ) : (
        <DataTable
          className="min-h-0 flex-1"
          label={t('pkg.tab.search')}
          rows={hits.data ?? []}
          columns={columns}
          getRowId={(h) => h.name}
          onSelectionChange={(_, focused) => focused && onPick(focused)}
          typeahead={(h) => h.name}
          empty={
            <p className="p-4 text-sm text-muted-foreground">
              {hits.status === 'loading' ? t('sa.loading') : t('pkg.noHits')}
            </p>
          }
        />
      )}
    </>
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
        width: 200,
        cell: (r) => r.id,
        sortValue: (r) => r.id,
      },
      { id: 'name', header: t('pkg.col.name'), width: 220, cell: (r) => r.name },
      {
        id: 'url',
        header: 'URL',
        width: 300,
        grow: true,
        cell: (r) => <span className="font-mono text-xs">{r.url}</span>,
        cellTitle: (r) => r.url,
      },
      {
        id: 'enabled',
        header: t('pkg.col.enabled'),
        width: 100,
        cell: (r) => (r.enabled ? t('pkg.yes') : t('pkg.no')),
      },
      {
        id: 'source',
        header: t('pkg.col.file'),
        width: 220,
        optional: true,
        cell: (r) => r.source,
      },
    ],
    [],
  );
  if (repos.status === 'error')
    return <ErrorPanel error={repos.error} onRetry={() => void repos.reload()} />;
  if (!repos.data) return <ListSkeleton rows={5} className="p-4" />;
  return (
    <DataTable
      className="min-h-0 flex-1"
      label={t('pkg.tab.repos')}
      tableId="sysadmin-repos"
      rows={repos.data}
      columns={columns}
      getRowId={(r) => `${r.source}|${r.id}|${r.url}`}
      empty={<p className="p-4 text-sm text-muted-foreground">{t('pkg.noRepos')}</p>}
    />
  );
}

function HistoryTab({ sessionId }: { sessionId: string }) {
  const { sudo, sudoKey } = useServer(sessionId);
  const hist = useRemote(`${sessionId}|${sudoKey}`, () => sysadminApi.history(sessionId, sudo));
  const columns = useMemo<DataTableColumn<PackageHistoryEntry>[]>(
    () => [
      { id: 'when', header: t('pkg.col.when'), width: 170, cell: (h) => h.when },
      { id: 'action', header: t('pkg.col.action'), width: 140, cell: (h) => h.action },
      {
        id: 'packages',
        header: t('pkg.col.packages'),
        width: 300,
        grow: true,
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
        cell: (h) => <span className="font-mono text-xs">{h.command ?? ''}</span>,
        cellTitle: (h) => h.command ?? '',
      },
    ],
    [],
  );
  if (hist.status === 'error')
    return <ErrorPanel error={hist.error} onRetry={() => void hist.reload()} />;
  if (!hist.data) return <ListSkeleton rows={5} className="p-4" />;
  if (!hist.data.available) {
    return (
      <div className="p-4">
        <Notice>{t('pkg.noHistory')}</Notice>
      </div>
    );
  }
  return (
    <DataTable
      className="min-h-0 flex-1"
      label={t('pkg.tab.history')}
      rows={hist.data.entries}
      columns={columns}
      getRowId={(h) => `${h.when}|${h.action}|${h.packages.length}|${h.command ?? ''}`}
      empty={<p className="p-4 text-sm text-muted-foreground">{t('pkg.historyEmpty')}</p>}
    />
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
    <aside
      aria-label={name}
      className="flex w-96 shrink-0 flex-col gap-3 overflow-auto border-l border-border p-4"
    >
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate font-semibold">{name}</h3>
        <IconButton label={t('sa.close')} icon={<X size={16} />} onClick={onClose} />
      </div>
      <div className="flex gap-2">
        {installed ? (
          <Button
            size="sm"
            variant="danger"
            icon={<Trash2 size={16} />}
            onClick={() => onChange({ kind: 'remove', packages: [name] })}
          >
            {t('pkg.remove')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            icon={<Download size={16} />}
            onClick={() => onChange({ kind: 'install', packages: [name] })}
          >
            {t('pkg.install')}
          </Button>
        )}
      </div>
      {d.status === 'error' ? (
        <p className="text-sm whitespace-pre-wrap text-destructive">{describeSysError(d.error)}</p>
      ) : !d.data ? (
        <ListSkeleton rows={4} />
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
    </aside>
  );
}

function DepList({ title, items }: { title: string; items: string[] }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title} ({items.length})
      </h4>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">—</p>
      ) : (
        <ul className="max-h-60 overflow-auto font-mono text-xs">
          {items.map((x) => (
            <li key={x} className="truncate" title={x}>
              {x}
            </li>
          ))}
        </ul>
      )}
    </section>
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
        <p className="text-sm whitespace-pre-wrap text-destructive">
          {describeSysError(plan.error)}
        </p>
      ) : !p ? (
        <p className="text-sm text-muted-foreground">{t('pkg.plan.running')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          {p.error && <p className="text-sm whitespace-pre-wrap text-destructive">{p.error}</p>}
          {!p.error && p.items.length === 0 && <Notice>{t('pkg.plan.nothing')}</Notice>}
          {groups.map((g) => (
            <section key={g.a} aria-label={t(`pkg.action.${g.a}`)}>
              <h4 className="mb-1 text-sm font-medium">
                {t(`pkg.action.${g.a}`)} ({g.items.length})
              </h4>
              <ul className="max-h-40 overflow-auto font-mono text-xs">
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
          <button
            type="button"
            className="self-start text-xs text-primary underline"
            onClick={() => setRaw((v) => !v)}
          >
            {raw ? t('pkg.plan.hideOutput') : t('pkg.plan.showOutput')}
          </button>
          {raw && (
            <pre className="max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
              {p.output}
            </pre>
          )}
        </div>
      )}
    </Dialog>
  );
}
