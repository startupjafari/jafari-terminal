import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  GitBranch as GitBranchIcon,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type {
  GitActionResult,
  GitBranch,
  GitChange,
  GitCommit,
  GitDiff,
  GitDiffTarget,
  GitDiscovery,
  GitOverview,
  GitStash,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { ListRow } from '../../../shared/ui/list-row';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../../shared/ui/toolbar';
import { Textarea } from '../../../shared/ui/textarea';
import { TableSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { cn } from '../../../shared/lib/utils';
import { useLayout } from '../../../stores/layout';
import { toast } from '../../../stores/toasts';
import { specLabel } from '../../workspace/titles';
import { runConfirmed } from '../ConfirmOperation';
import { editInServer, useServerFiles } from '../files';
import type { SectionViewProps } from '../sections';
import { gitApi } from './api';
import { CiPanel } from './CiPanel';
import { DiffView } from './DiffView';
import { describeGitError, reportAction } from './errors';
import { DetailsSplit } from '../../../shared/ui/details-split';
// ── s7d ──
import { cached } from '../perf/cache';
// ── end s7d ──
// ── s7a: links ──
import { linkItem, terminalItem, useIntent, usePending } from '../links/links';
import { dirOf, relativeTo, repoOf } from '../links/model';
// ── end s7a ──

type Tab = 'changes' | 'history' | 'branches' | 'stash' | 'remotes' | 'ci';

/** The repository chosen per SSH session survives switching sections. */
const chosen = new Map<string, string>();

const PAGE = 200;

function when(secs: number): string {
  if (!secs) return '';
  return new Date(secs * 1000).toLocaleString();
}

// ── s7d ──
/** Repositories on a server change rarely: found again after this, or on «Обновить». */
const DISCOVERY_TTL_MS = 10 * 60_000;
// ── end s7d ──

/**
 * Git & CI/CD (ТЗ §20): repositories found on the server (or added by
 * path), the current branch, changes with diff, staging and commit, history,
 * branches, stash, remotes, pull/fetch/push, CI definitions and pipelines.
 * Every action goes through the engine: confirmation by danger and
 * environment, audit.
 */
export default function GitSection({ sessionId, tabId, compact }: SectionViewProps) {
  const [discovery, setDiscovery] = useState<GitDiscovery | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [searching, setSearching] = useState(true);
  const [repo, setRepo] = useState<string | null>(chosen.get(sessionId) ?? null);
  const [addPath, setAddPath] = useState('');

  // State is set only in the promise callbacks: the effect below starts it.
  // ── s7d: discovery is cached per connection; «Обновить» asks again ──
  const fetchDiscovery = useCallback(
    (force = false) =>
      cached(sessionId, 'git.discover', DISCOVERY_TTL_MS, () => gitApi.discover(sessionId), force)
        .then(
          (d) => {
            setDiscovery(d);
            setDiscoverError(null);
            setRepo((cur) => {
              if (cur && d.repos.some((r) => r.path === cur)) return cur;
              const first = d.repos.find((r) => r.exists)?.path ?? null;
              if (first) chosen.set(sessionId, first);
              return cur ?? first;
            });
          },
          (e: unknown) => setDiscoverError(describeGitError(e)),
        )
        .finally(() => setSearching(false)),
    [sessionId],
  );

  useEffect(() => {
    void fetchDiscovery();
  }, [fetchDiscovery]);

  const discover = useCallback(() => {
    setSearching(true);
    setDiscoverError(null);
    return fetchDiscovery(true);
  }, [fetchDiscovery]);
  // ── end s7d ──

  const pick = (path: string) => {
    chosen.set(sessionId, path);
    setRepo(path);
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const p = addPath.trim();
    if (!p.startsWith('/')) {
      toast.error(t('git.addAbsolute'));
      return;
    }
    try {
      await gitApi.addRepo(sessionId, p);
      setAddPath('');
      pick(p.replace(/\/+$/, '') || '/');
      await discover();
    } catch (err) {
      toast.error(describeGitError(err));
    }
  };

  const remove = async (path: string) => {
    try {
      await gitApi.removeRepo(sessionId, path);
      if (repo === path) {
        chosen.delete(sessionId);
        setRepo(null);
      }
      await discover();
    } catch (err) {
      toast.error(describeGitError(err));
    }
  };

  const current = discovery?.repos.find((r) => r.path === repo);

  // ── s7a: links ── a repository, or any path in one (a file from «Файлы»/the editor)
  const [seed, setSeed] = useState<{ n: number; view?: Tab; path?: string }>({ n: 0 });
  const find = usePending<GitDiscovery, { repo?: string; path?: string; view?: Tab }>(
    discovery ? [discovery] : null,
    () => true,
    (d, want) => {
      const known = d.repos.filter((r) => r.exists).map((r) => r.path);
      // `repo` may be any folder inside the work tree (`git status` run in
      // a subfolder): the longest known root containing it.
      const inside = want.path ?? want.repo;
      const root =
        (want.repo ? repoOf(want.repo, known) : null) ?? (inside ? repoOf(inside, known) : null);
      if (root && known.includes(root)) {
        pick(root);
        const rel = want.path && want.path !== root ? relativeTo(root, want.path) : undefined;
        setSeed((x) => ({ n: x.n + 1, view: want.view, path: rel }));
      } else {
        // Not a known repository: offer it in «Добавить» (the user adds it).
        const dir = want.repo ?? (want.path ? want.path : null);
        if (dir) setAddPath(dir);
        toast.info(t('links.git.notKnown', { path: dir ?? '' }));
      }
    },
  );
  useIntent(tabId, 'git', (i) => {
    if (!i.repo && !i.path && !i.view) return;
    const view: Tab | undefined =
      i.view === 'log'
        ? 'history'
        : i.view === 'changes' || i.view === 'diff'
          ? 'changes'
          : undefined;
    if (!i.repo && !i.path) {
      if (view) setSeed((x) => ({ n: x.n + 1, view }));
      return;
    }
    find({ repo: i.repo, path: i.path, view: view ?? (i.path ? 'changes' : undefined) });
  });
  // ── end s7a ──

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <Toolbar label={t('ui3.modules.git.repoToolbar')}>
        <GitBranchIcon aria-hidden className="size-(--icon) shrink-0 text-muted-foreground" />
        <Choice
          className="w-128 max-w-full min-w-40 shrink"
          label={t('git.repository')}
          placeholder={t('git.chooseRepo')}
          value={repo ?? ''}
          onChange={pick}
          disabled={!discovery || discovery.repos.length === 0}
          options={(discovery?.repos ?? []).map((r) => ({
            value: r.path,
            disabled: !r.exists,
            label: `${r.path}${r.head ? ` — ${r.head}` : ''}${r.added ? ` · ${t('git.added')}` : ''}${
              !r.exists ? ` · ${t('git.missing')}` : ''
            }`,
          }))}
        />
        <IconButton
          label={t('git.search')}
          icon={<RefreshCw className={cn('size-(--icon)', searching && 'animate-spin')} />}
          onClick={() => void discover()}
          disabled={searching}
        />
        {current?.added && (
          <IconButton
            label={t('git.forget')}
            icon={<Trash2 className="size-(--icon)" />}
            onClick={() => void remove(current.path)}
          />
        )}
        {!compact && (
          <form
            onSubmit={(e) => void add(e)}
            className="ml-auto flex min-w-0 shrink items-center gap-1"
          >
            <Input
              value={addPath}
              onChange={(e) => setAddPath(e.target.value)}
              placeholder={t('git.addPlaceholder')}
              aria-label={t('git.addPath')}
              className="w-64 min-w-24 shrink"
              spellCheck={false}
            />
            <Button
              type="submit"
              icon={<Plus className="size-(--icon)" />}
              disabled={!addPath.trim()}
            >
              {t('git.add')}
            </Button>
          </form>
        )}
      </Toolbar>
      {discovery?.truncated && (
        <p
          role="status"
          className="border-b border-border bg-warning/10 px-(--pad-x) py-1 text-body"
        >
          {t('git.searchTruncated')}
        </p>
      )}
      {discoverError && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.searchFailed')}
          message={<span className="whitespace-pre-wrap">{discoverError}</span>}
          onRetry={() => void discover()}
          className="m-2"
        />
      )}
      {repo ? (
        <RepoView
          key={`${repo}|${seed.n}`}
          sessionId={sessionId}
          tabId={tabId}
          repo={repo}
          compact={!!compact}
          initial={seed}
        />
      ) : searching ? (
        <RepoSkeleton />
      ) : (
        <PanelLayout>
          <Panel className="flex-1">
            <EmptyState
              icon={<GitBranchIcon />}
              title={t('git.noRepos')}
              description={t('git.noReposHint')}
            />
          </Panel>
        </PanelLayout>
      )}
    </div>
  );
}

/**
 * A repository's first load: the shape it opens with — the branch bar, the tab strip,
 * the changes table (status | path) on its card. Nothing moves when it arrives.
 */
function RepoSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col" role="status" aria-label={t('git.loading')}>
      <div className="h-(--h-toolbar) shrink-0 border-b border-border" />
      <div className="h-(--h-toolbar) shrink-0 border-b border-border" />
      <PanelLayout>
        <Panel className="flex-1">
          <TableSkeleton columns={[{ width: 64 }, { grow: 1 }]} />
        </Panel>
      </PanelLayout>
    </div>
  );
}

function RepoView({
  sessionId,
  tabId,
  repo,
  compact,
  // ── s7a: links ──
  initial,
  // ── end s7a ──
}: {
  sessionId: string;
  tabId: string;
  repo: string;
  compact: boolean;
  // ── s7a: links ──
  /** The tab and file a link opened the repository with. */
  initial?: { view?: Tab; path?: string };
  // ── end s7a ──
}) {
  const [ov, setOv] = useState<GitOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>(initial?.view ?? 'changes');

  const fetchOverview = useCallback(
    () =>
      gitApi
        .overview(sessionId, repo)
        .then(
          (o) => {
            setOv(o);
            setError(null);
          },
          (e: unknown) => setError(describeGitError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, repo],
  );

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview]);

  const reload = useCallback(() => {
    setLoading(true);
    return fetchOverview();
  }, [fetchOverview]);

  /** Runs an action through the confirmation, reports it, refreshes. */
  const act = useCallback(
    async (run: (confirmed: boolean) => Promise<GitActionResult>, done: MessageKey) => {
      setBusy(true);
      try {
        return reportAction(await runConfirmed(run), done);
      } catch (e) {
        toast.error(describeGitError(e));
        return false;
      } finally {
        setBusy(false);
        void reload();
      }
    },
    [reload],
  );

  const push = () => {
    if (!ov) return;
    const remote = ov.remotes.find((r) => r.name === 'origin') ?? ov.remotes[0];
    const up: [string, string] | null =
      !ov.upstream && ov.branch && remote ? [remote.name, ov.branch] : null;
    void act((c) => gitApi.sync(sessionId, repo, 'push', up, c), 'git.pushed');
  };

  if (!ov && error) {
    return (
      <PanelLayout>
        <Panel className="flex-1">
          <ErrorState
            title={t('git.openFailed')}
            message={<span className="whitespace-pre-wrap">{error}</span>}
            onRetry={() => void reload()}
            retryLabel={t('caps.retry')}
          />
        </Panel>
      </PanelLayout>
    );
  }
  if (!ov) return <RepoSkeleton />;

  const syncActions: ToolbarAction[] = [
    {
      id: 'fetch',
      label: 'Fetch',
      icon: <RefreshCw className="size-(--icon)" />,
      busy,
      onSelect: () =>
        void act((c) => gitApi.sync(sessionId, repo, 'fetch', null, c), 'git.fetched'),
    },
    {
      id: 'pull',
      label: 'Pull',
      icon: <ArrowDownToLine className="size-(--icon)" />,
      disabled: busy || !ov.upstream,
      onSelect: () => void act((c) => gitApi.sync(sessionId, repo, 'pull', null, c), 'git.pulled'),
    },
    {
      id: 'push',
      label: 'Push',
      icon: <ArrowUpFromLine className="size-(--icon)" />,
      disabled: busy || !ov.branch || ov.remotes.length === 0,
      onSelect: push,
    },
    {
      id: 'refresh',
      label: t('caps.refresh'),
      icon: <RefreshCw className={cn('size-(--icon)', loading && 'animate-spin')} />,
      iconOnly: true,
      pinned: true,
      onSelect: () => void reload(),
    },
  ];

  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: 'changes', label: t('git.tab.changes'), count: ov.changes.length },
    { value: 'history', label: t('git.tab.history') },
    { value: 'branches', label: t('git.tab.branches') },
    { value: 'stash', label: t('git.tab.stash'), count: ov.stashes.length },
    { value: 'remotes', label: t('git.tab.remotes') },
    { value: 'ci', label: t('git.tab.ci'), count: ov.ci.length },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('ui3.modules.git.syncToolbar')} className="text-body">
        <span className="min-w-0 shrink truncate font-medium">
          {ov.branch ?? t('git.detached', { oid: ov.head?.slice(0, 8) ?? '' })}
        </span>
        {ov.upstream && (
          <span className="min-w-0 shrink truncate text-muted-foreground tabular-nums">
            → {ov.upstream}
            {ov.ahead > 0 && ` ↑${ov.ahead}`}
            {ov.behind > 0 && ` ↓${ov.behind}`}
          </span>
        )}
        {!ov.upstream && (
          // Says why Pull is off (the button has no tooltip in the toolbar).
          <span className="min-w-0 shrink truncate text-caption text-muted-foreground">
            {t('git.noUpstream')}
          </span>
        )}
        {ov.state !== 'clean' && (
          <Badge variant="destructive" className="shrink-0">
            {t(`git.state.${ov.state}` as MessageKey)}
          </Badge>
        )}
        <ToolbarActions align="end" actions={syncActions} className="min-w-(--h-md)" />
      </Toolbar>
      {error && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.refreshFailed')}
          message={<span className="whitespace-pre-wrap">{error}</span>}
          onRetry={() => void reload()}
          className="m-2"
        />
      )}
      <div className="flex h-(--h-toolbar) shrink-0 items-center border-b border-border px-(--pad-x)">
        <SegmentedTabs
          compact
          items={tabs}
          value={tab}
          onChange={setTab}
          aria-label={t('git.tabs')}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'changes' && (
          <ChangesTab
            sessionId={sessionId}
            // ── s7a: links ──
            tabId={tabId}
            initialFocus={initial?.path}
            // ── end s7a ──
            repo={repo}
            ov={ov}
            act={act}
            busy={busy}
            compact={compact}
          />
        )}
        {tab === 'history' && <HistoryTab sessionId={sessionId} repo={repo} compact={compact} />}
        {tab === 'branches' && (
          <BranchesTab sessionId={sessionId} repo={repo} ov={ov} act={act} busy={busy} />
        )}
        {tab === 'stash' && (
          <StashTab sessionId={sessionId} repo={repo} stashes={ov.stashes} act={act} busy={busy} />
        )}
        {tab === 'remotes' && <RemotesTab ov={ov} />}
        {tab === 'ci' && <CiTab sessionId={sessionId} tabId={tabId} repo={repo} ov={ov} />}
      </div>
    </div>
  );
}

type Act = (
  run: (confirmed: boolean) => Promise<GitActionResult>,
  done: MessageKey,
) => Promise<boolean>;

const KIND_LETTER: Record<GitChange['kind'], string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typeChanged: 'T',
  untracked: '?',
  ignored: '!',
  conflicted: 'U',
};

function useDiff(sessionId: string, repo: string, target: GitDiffTarget | null) {
  // The answer remembers what it is for: a stale one is never shown and
  // nothing has to be cleared synchronously in the effect.
  const [got, setGot] = useState<{ key: string; diff: GitDiff | null; error: string | null }>({
    key: '',
    diff: null,
    error: null,
  });
  const key = target ? `${sessionId}\u0001${repo}\u0001${JSON.stringify(target)}` : '';
  useEffect(() => {
    if (!target) return;
    let live = true;
    gitApi.diff(sessionId, repo, target).then(
      (diff) => live && setGot({ key, diff, error: null }),
      (e: unknown) => live && setGot({ key, diff: null, error: describeGitError(e) }),
    );
    return () => {
      live = false;
    };
    // `key` stands for `target` (a new object every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const fresh = key !== '' && got.key === key;
  return { diff: fresh ? got.diff : null, error: fresh ? got.error : null };
}

function ChangesTab({
  sessionId,
  repo,
  ov,
  act,
  busy,
  compact,
  // ── s7a: links ──
  tabId,
  initialFocus,
  // ── end s7a ──
}: {
  // ── s7a: links ──
  tabId: string;
  /** A changed file to show the diff of (relative to the repository). */
  initialFocus?: string;
  // ── end s7a ──
  sessionId: string;
  repo: string;
  ov: GitOverview;
  act: Act;
  busy: boolean;
  compact: boolean;
}) {
  // ── s7a: links ── (a file without changes is simply not focused)
  const [selected, setSelected] = useState<string[]>(
    initialFocus && ov.changes.some((c) => c.path === initialFocus) ? [initialFocus] : [],
  );
  const [focused, setFocused] = useState<string | null>(
    initialFocus && ov.changes.some((c) => c.path === initialFocus) ? initialFocus : null,
  );
  // ── end s7a ──
  const [showStaged, setShowStaged] = useState(false);
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);

  const byPath = useMemo(() => new Map(ov.changes.map((c) => [c.path, c])), [ov.changes]);
  const sel = selected.map((p) => byPath.get(p)).filter((c): c is GitChange => !!c);
  // The diff follows the selection: the focused file while it is selected,
  // else the only selected one; nothing selected — no diff pane.
  const focusPath =
    focused && selected.includes(focused) ? focused : selected.length === 1 ? selected[0]! : null;
  const focus = focusPath ? byPath.get(focusPath) : undefined;
  const target: GitDiffTarget | null = !focus
    ? null
    : focus.kind === 'untracked'
      ? { kind: 'untracked', path: focus.path }
      : (showStaged && focus.staged) || !focus.unstaged
        ? { kind: 'staged', path: focus.path }
        : { kind: 'worktree', path: focus.path };
  const { diff, error } = useDiff(sessionId, repo, target);

  const columns = useMemo<DataTableColumn<GitChange>[]>(
    () => [
      {
        id: 'status',
        header: t('git.col.status'),
        width: 64,
        cell: (c) => (
          <span className="font-mono" title={t(`git.kind.${c.kind}` as MessageKey)}>
            <span className={cn(c.staged && 'text-success')}>
              {c.index === '.' ? ' ' : c.index}
            </span>
            <span className={cn(c.unstaged && 'text-warning-foreground dark:text-warning')}>
              {c.worktree === '.' ? ' ' : c.kind === 'untracked' ? '?' : c.worktree}
            </span>
          </span>
        ),
        sortValue: (c) => KIND_LETTER[c.kind],
      },
      {
        id: 'path',
        header: t('git.col.path'),
        width: 360,
        grow: true,
        cell: (c) => (c.origPath ? `${c.origPath} → ${c.path}` : c.path),
        sortValue: (c) => c.path,
        cellTitle: (c) => c.path,
      },
    ],
    [],
  );

  const paths = (f: (c: GitChange) => boolean) => sel.filter(f).map((c) => c.path);
  const toStage = paths((c) => c.unstaged);
  const toUnstage = paths((c) => c.staged);
  const toDiscard = paths((c) => c.unstaged && c.kind !== 'untracked');
  const toClean = paths((c) => c.kind === 'untracked');
  const stagedCount = ov.changes.filter((c) => c.staged).length;

  const commit = async () => {
    const ok = await act((c) => gitApi.commit(sessionId, repo, message, amend, c), 'git.committed');
    if (ok) {
      setMessage('');
      setAmend(false);
    }
  };

  const fileActions: ToolbarAction[] = [
    {
      id: 'stage',
      label: t('git.stage'),
      disabled: busy || toStage.length === 0,
      onSelect: () =>
        void act((c) => gitApi.files(sessionId, repo, 'stage', toStage, c), 'git.staged'),
    },
    {
      id: 'unstage',
      label: t('git.unstage'),
      disabled: busy || toUnstage.length === 0,
      onSelect: () =>
        void act((c) => gitApi.files(sessionId, repo, 'unstage', toUnstage, c), 'git.unstaged'),
    },
    {
      id: 'discard',
      label: t('git.discard'),
      variant: 'danger',
      separatorBefore: true,
      disabled: busy || toDiscard.length === 0,
      onSelect: () =>
        void act((c) => gitApi.files(sessionId, repo, 'discard', toDiscard, c), 'git.discarded'),
    },
    {
      id: 'clean',
      label: t('git.clean'),
      variant: 'danger',
      disabled: busy || toClean.length === 0,
      onSelect: () =>
        void act((c) => gitApi.files(sessionId, repo, 'clean', toClean, c), 'git.cleaned'),
    },
    {
      id: 'all',
      label: t('git.selectAll'),
      variant: 'ghost',
      separatorBefore: true,
      disabled: ov.changes.length === 0,
      onSelect: () => setSelected(ov.changes.map((c) => c.path)),
    },
  ];

  const diffPanel = focus && (
    <Panel
      aria-label={t('git.diff')}
      className="min-h-0 flex-1"
      title={<span title={focus.path}>{focus.path}</span>}
      actions={
        focus.staged && focus.unstaged ? (
          <label className="flex items-center gap-1.5 text-body">
            <Checkbox checked={showStaged} onCheckedChange={(v) => setShowStaged(v === true)} />
            {t('git.showStaged')}
          </label>
        ) : undefined
      }
      scroll
    >
      {error && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.diffFailed')}
          message={<span className="whitespace-pre-wrap">{error}</span>}
          className="m-2"
        />
      )}
      {!diff && !error && <TextSkeleton lines={20} />}
      {diff && !error && <DiffView diff={diff} />}
    </Panel>
  );

  return (
    <PanelLayout>
      <DetailsSplit
        key={compact ? 'v' : 'h'}
        direction={compact ? 'vertical' : 'horizontal'}
        id={compact ? 'git.changes.diff.v' : 'git.changes.diff'}
        defaultSize={compact ? 240 : 480}
        minSize={compact ? 120 : 240}
        minOtherSize={compact ? 160 : 280}
        label={t('ui3.modules.git.resizeChanges')}
        details={diffPanel}
      >
        <Panel
          aria-label={t('git.tab.changes')}
          className="min-h-0 flex-1"
          toolbar={
            <Toolbar label={t('ui3.modules.git.changesToolbar')} bordered={false}>
              <ToolbarActions actions={fileActions} />
            </Toolbar>
          }
        >
          {ov.changesTruncated && (
            <p role="status" className="bg-warning/10 px-2 py-1 text-body">
              {t('git.changesTruncated', { n: ov.changes.length })}
            </p>
          )}
          <div className="min-h-0 flex-1">
            <DataTable
              label={t('git.tab.changes')}
              tableId="git.changes"
              rows={ov.changes}
              columns={columns}
              getRowId={(c) => c.path}
              selected={selected}
              focused={focused}
              onSelectionChange={(s, f) => {
                setSelected(s);
                setFocused(f);
              }}
              typeahead={(c) => c.path}
              // ── s7a: links ── a changed file in the editor, «Файлы», a shell there
              contextMenu={(rows) => {
                const c = rows.length === 1 ? rows[0]! : null;
                if (!c) return [];
                const abs = repo === '/' ? `/${c.path}` : `${repo}/${c.path}`;
                return [
                  c.kind !== 'deleted' &&
                    linkItem(
                      tabId,
                      sessionId,
                      { section: 'editor', path: abs },
                      t('links.openEditor'),
                    ),
                  linkItem(
                    tabId,
                    sessionId,
                    { section: 'files', path: dirOf(abs), select: abs },
                    t('links.openInFiles'),
                  ),
                  terminalItem(tabId, sessionId, dirOf(abs)),
                ];
              }}
              // ── end s7a ──
              empty={<EmptyState title={t('git.clean.none')} />}
            />
          </div>
          <div className="flex shrink-0 flex-col gap-2 border-t border-border p-(--panel-gap)">
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={t('git.messagePlaceholder')}
              aria-label={t('git.message')}
              rows={compact ? 2 : 3}
              spellCheck
            />
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-body">
                <Checkbox checked={amend} onCheckedChange={(v) => setAmend(v === true)} />
                {t('git.amend')}
              </label>
              <span className="truncate text-caption text-muted-foreground">
                {t('git.stagedCount', { n: stagedCount })}
              </span>
              <Button
                variant="primary"
                className="ml-auto shrink-0"
                disabled={busy || !message.trim() || (stagedCount === 0 && !amend)}
                onClick={() => void commit()}
              >
                {t('git.commit')}
              </Button>
            </div>
          </div>
        </Panel>
      </DetailsSplit>
    </PanelLayout>
  );
}

function HistoryTab({
  sessionId,
  repo,
  compact,
}: {
  sessionId: string;
  repo: string;
  compact: boolean;
}) {
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [more, setMore] = useState(false);
  const [all, setAll] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);

  const fetchPage = useCallback(
    (skip: number) =>
      gitApi
        .log(sessionId, repo, skip, PAGE, all)
        .then(
          (page) => {
            setCommits((prev) => (skip === 0 ? page.commits : [...prev, ...page.commits]));
            setMore(page.more);
            setError(null);
          },
          (e: unknown) => setError(describeGitError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, repo, all],
  );

  useEffect(() => {
    void fetchPage(0);
  }, [fetchPage]);

  const load = (skip: number) => {
    setLoading(true);
    return fetchPage(skip);
  };

  const { diff, error: diffError } = useDiff(
    sessionId,
    repo,
    focused ? { kind: 'commit', oid: focused } : null,
  );

  const columns = useMemo<DataTableColumn<GitCommit>[]>(
    () => [
      {
        id: 'subject',
        header: t('git.col.subject'),
        width: 320,
        grow: true,
        maxWidth: 720,
        pinned: true,
        cell: (c) => (
          <span className="flex min-w-0 items-center gap-1">
            {c.refs.slice(0, 3).map((r) => (
              <Badge key={r} variant="secondary" className="shrink-0">
                {r}
              </Badge>
            ))}
            <span className="truncate">{c.subject}</span>
          </span>
        ),
        cellTitle: (c) => c.subject,
      },
      {
        id: 'author',
        header: t('git.col.author'),
        width: 140,
        cell: (c) => c.author,
        optional: true,
      },
      {
        id: 'date',
        header: t('git.col.date'),
        width: 150,
        cell: (c) => when(c.time),
        optional: true,
      },
      {
        id: 'oid',
        header: t('git.col.commit'),
        width: 88,
        cell: (c) => <span className="font-mono text-mono">{c.oid.slice(0, 8)}</span>,
      },
    ],
    [],
  );

  const commit = focused ? commits.find((c) => c.oid === focused) : undefined;
  const diffPanel = focused && (
    <Panel
      aria-label={t('git.diff')}
      className="min-h-0 flex-1"
      title={<span title={commit?.subject}>{commit?.subject ?? focused.slice(0, 8)}</span>}
      description={<span className="font-mono">{focused.slice(0, 8)}</span>}
      scroll
    >
      {diffError && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.diffFailed')}
          message={<span className="whitespace-pre-wrap">{diffError}</span>}
          className="m-2"
        />
      )}
      {!diff && !diffError && <TextSkeleton lines={20} />}
      {diff && !diffError && <DiffView diff={diff} />}
    </Panel>
  );

  return (
    <PanelLayout>
      <DetailsSplit
        key={compact ? 'v' : 'h'}
        direction={compact ? 'vertical' : 'horizontal'}
        id={compact ? 'git.history.diff.v' : 'git.history.diff'}
        defaultSize={compact ? 240 : 440}
        minSize={compact ? 120 : 240}
        minOtherSize={compact ? 160 : 280}
        label={t('ui3.modules.git.resizeHistory')}
        details={diffPanel}
      >
        <Panel
          aria-label={t('git.tab.history')}
          className="min-h-0 flex-1"
          toolbar={
            <Toolbar
              label={t('ui3.modules.git.historyToolbar')}
              bordered={false}
              className="text-body"
            >
              <label className="flex items-center gap-1.5">
                <Checkbox
                  checked={all}
                  onCheckedChange={(v) => {
                    setLoading(true);
                    setAll(v === true);
                  }}
                />
                {t('git.allBranches')}
              </label>
              <span className="ml-auto truncate text-caption text-muted-foreground tabular-nums">
                {t('git.commitsShown', { n: commits.length })}
              </span>
            </Toolbar>
          }
          footer={
            more ? (
              <Button
                size="sm"
                variant="secondary"
                className="mx-auto"
                busy={loading}
                onClick={() => void load(commits.length)}
              >
                {t('git.loadMore')}
              </Button>
            ) : undefined
          }
        >
          <DataTable
            label={t('git.tab.history')}
            tableId="git.history"
            className="min-h-0 flex-1"
            rows={commits}
            columns={columns}
            getRowId={(c) => c.oid}
            focused={focused}
            selected={focused ? [focused] : []}
            // One commit at a time; Ctrl+click on it clears the selection (and the diff).
            onSelectionChange={(sel, f) =>
              setFocused(sel.length === 0 ? null : f && sel.includes(f) ? f : sel[0]!)
            }
            loading={loading}
            error={error}
            onRetry={() => void load(0)}
            empty={<EmptyState title={t('git.noCommits')} />}
          />
        </Panel>
      </DetailsSplit>
    </PanelLayout>
  );
}

function BranchesTab({
  sessionId,
  repo,
  ov,
  act,
  busy,
}: {
  sessionId: string;
  repo: string;
  ov: GitOverview;
  act: Act;
  busy: boolean;
}) {
  const [focused, setFocused] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [switchTo, setSwitchTo] = useState(true);
  const branch = ov.branches.find((b) => (b.remote ? 'r:' : 'l:') + b.name === focused);

  const columns = useMemo<DataTableColumn<GitBranch>[]>(
    () => [
      {
        id: 'name',
        header: t('git.col.branch'),
        width: 220,
        grow: true,
        maxWidth: 440,
        pinned: true,
        cell: (b) => (
          <span className={cn('flex items-center gap-1', b.current && 'font-semibold')}>
            {b.current && <span aria-label={t('git.current')}>●</span>}
            {b.name}
            {b.remote && <Badge variant="secondary">{t('git.remote')}</Badge>}
            {b.gone && <Badge variant="destructive">{t('git.gone')}</Badge>}
          </span>
        ),
        sortValue: (b) => `${b.remote ? 1 : 0}${b.name}`,
      },
      {
        id: 'upstream',
        header: t('git.col.upstream'),
        width: 180,
        optional: true,
        cell: (b) =>
          b.upstream ? (
            `${b.upstream}${b.ahead ? ` ↑${b.ahead}` : ''}${b.behind ? ` ↓${b.behind}` : ''}`
          ) : (
            <span className="text-subtle-foreground">—</span>
          ),
      },
      {
        id: 'subject',
        header: t('git.col.subject'),
        width: 260,
        grow: 0.5,
        maxWidth: 560,
        optional: true,
        cell: (b) => b.subject,
      },
      {
        id: 'date',
        header: t('git.col.date'),
        width: 150,
        optional: true,
        cell: (b) => when(b.time),
        sortValue: (b) => b.time,
        descFirst: true,
      },
    ],
    [],
  );

  const checkout = () => {
    if (!branch || branch.current) return;
    if (branch.remote) {
      const local = branch.name.slice(branch.name.indexOf('/') + 1);
      void act((c) => gitApi.checkout(sessionId, repo, local, branch.name, c), 'git.checkedOut');
    } else {
      void act((c) => gitApi.checkout(sessionId, repo, branch.name, null, c), 'git.checkedOut');
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    const ok = await act(
      (c) => gitApi.branchCreate(sessionId, repo, n, null, switchTo, c),
      'git.branchCreated',
    );
    if (ok) setName('');
  };

  const branchActions: ToolbarAction[] = [
    {
      id: 'checkout',
      label: t('git.checkout'),
      variant: 'primary',
      pinned: true,
      disabled: busy || !branch || branch.current,
      onSelect: checkout,
    },
    {
      id: 'delete',
      label: t('git.deleteBranch'),
      variant: 'danger',
      disabled: busy || !branch || branch.current || branch.remote,
      onSelect: () => {
        if (!branch) return;
        void act((c) => gitApi.branchDelete(sessionId, repo, branch.name, c), 'git.branchDeleted');
      },
    },
  ];

  return (
    <PanelLayout>
      <Panel
        aria-label={t('git.tab.branches')}
        className="min-h-0 flex-1"
        toolbar={
          <Toolbar label={t('ui3.modules.git.branchesToolbar')} bordered={false}>
            <ToolbarActions actions={branchActions} className="min-w-(--h-md)" />
            <form
              onSubmit={(e) => void create(e)}
              className="ml-auto flex min-w-0 shrink items-center gap-1"
            >
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('git.newBranch')}
                aria-label={t('git.newBranch')}
                className="w-48 min-w-24 shrink"
                spellCheck={false}
              />
              <label className="flex shrink-0 items-center gap-1 text-body">
                <Checkbox checked={switchTo} onCheckedChange={(v) => setSwitchTo(v === true)} />
                {t('git.switchToIt')}
              </label>
              <Button
                type="submit"
                icon={<Plus className="size-(--icon)" />}
                disabled={busy || !name.trim()}
              >
                {t('git.create')}
              </Button>
            </form>
          </Toolbar>
        }
      >
        <DataTable
          className="min-h-0 flex-1"
          label={t('git.tab.branches')}
          tableId="git.branches"
          rows={ov.branches}
          columns={columns}
          getRowId={(b) => (b.remote ? 'r:' : 'l:') + b.name}
          selected={focused ? [focused] : []}
          focused={focused}
          onSelectionChange={(_s, f) => setFocused(f)}
          onActivate={() => checkout()}
          typeahead={(b) => b.name}
          empty={<EmptyState title={t('git.noBranches')} />}
        />
      </Panel>
    </PanelLayout>
  );
}

function StashTab({
  sessionId,
  repo,
  stashes,
  act,
  busy,
}: {
  sessionId: string;
  repo: string;
  stashes: GitStash[];
  act: Act;
  busy: boolean;
}) {
  const [message, setMessage] = useState('');
  const [untracked, setUntracked] = useState(false);

  const push = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await act(
      (c) => gitApi.stashPush(sessionId, repo, message, untracked, c),
      'git.stashed',
    );
    if (ok) setMessage('');
  };

  // Every stash action goes through the confirmation (`act` → runConfirmed).
  const stashAct = (op: 'apply' | 'pop' | 'drop', st: GitStash) =>
    void act(
      (c) => gitApi.stash(sessionId, repo, op, st.index, c),
      op === 'drop' ? 'git.stashDropped' : 'git.stashApplied',
    );

  const columns: DataTableColumn<GitStash>[] = [
    {
      id: 'ref',
      header: 'Stash',
      width: 96,
      pinned: true,
      className: 'font-mono text-mono text-muted-foreground',
      cell: (st) => `stash@{${st.index}}`,
      sortValue: (st) => st.index,
    },
    {
      id: 'message',
      header: t('git.col.subject'),
      width: 280,
      grow: true,
      maxWidth: 720,
      cell: (st) => st.message,
      sortValue: (st) => st.message,
    },
    {
      id: 'date',
      header: t('git.col.date'),
      width: 150,
      descFirst: true,
      className: 'text-muted-foreground tabular-nums',
      cell: (st) => when(st.time),
      sortValue: (st) => st.time,
    },
    {
      id: 'actions',
      header: '',
      width: 236,
      resizable: false,
      cell: (st) => (
        <span className="flex items-center gap-1">
          <Button tabIndex={-1} disabled={busy} onClick={() => stashAct('apply', st)}>
            {t('git.stashApply')}
          </Button>
          <Button tabIndex={-1} disabled={busy} onClick={() => stashAct('pop', st)}>
            {t('git.stashPop')}
          </Button>
          <IconButton
            label={t('git.stashDrop')}
            icon={<Trash2 className="size-(--icon)" />}
            tabIndex={-1}
            disabled={busy}
            onClick={() => stashAct('drop', st)}
          />
        </span>
      ),
    },
  ];

  return (
    <PanelLayout>
      <Panel
        aria-label={t('git.tab.stash')}
        className="min-h-0 flex-1"
        toolbar={
          <form onSubmit={(e) => void push(e)}>
            <Toolbar label={t('ui3.modules.git.stashToolbar')} bordered={false}>
              <Input
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t('git.stashMessage')}
                aria-label={t('git.stashMessage')}
                className="w-64 min-w-24 shrink"
              />
              <label className="flex shrink-0 items-center gap-1 text-body">
                <Checkbox checked={untracked} onCheckedChange={(v) => setUntracked(v === true)} />
                {t('git.stashUntracked')}
              </label>
              <Button
                variant="primary"
                type="submit"
                disabled={busy}
                className="shrink-0"
              >
                {t('git.stashPush')}
              </Button>
            </Toolbar>
          </form>
        }
      >
        <DataTable
          label={t('git.tab.stash')}
          tableId="git.stash"
          rows={stashes}
          columns={columns}
          getRowId={(st) => String(st.index)}
          typeahead={(st) => st.message}
          onActivate={(rows) => rows[0] && stashAct('apply', rows[0])}
          contextMenu={(rows) => {
            const st = rows[0];
            if (!st || busy) return [];
            return [
              { label: t('git.stashApply'), action: () => stashAct('apply', st) },
              { label: t('git.stashPop'), action: () => stashAct('pop', st) },
              'separator',
              { label: t('git.stashDrop'), action: () => stashAct('drop', st) },
            ];
          }}
          empty={<EmptyState title={t('git.noStash')} />}
          className="min-h-0 flex-1"
        />
      </Panel>
    </PanelLayout>
  );
}

const REMOTE_COLUMNS: DataTableColumn<GitOverview['remotes'][number]>[] = [
  {
    id: 'name',
    header: t('git.col.remote'),
    width: 140,
    pinned: true,
    className: 'font-medium',
    cell: (r) => r.name,
    sortValue: (r) => r.name,
  },
  {
    id: 'fetch',
    header: 'Fetch',
    width: 280,
    grow: true,
    maxWidth: 640,
    selectable: true,
    className: 'font-mono text-mono',
    cell: (r) => r.fetchUrl,
    sortValue: (r) => r.fetchUrl,
  },
  {
    id: 'push',
    header: 'Push',
    width: 280,
    grow: true,
    maxWidth: 640,
    selectable: true,
    className: 'font-mono text-mono',
    cell: (r) => r.pushUrl,
    sortValue: (r) => r.pushUrl,
  },
];

function RemotesTab({ ov }: { ov: GitOverview }) {
  return (
    <PanelLayout>
      <Panel
        aria-label={t('git.tab.remotes')}
        className="min-h-0 flex-1"
        footer={t('git.remotesHint')}
      >
        <DataTable
          label={t('git.tab.remotes')}
          tableId="git.remotes"
          rows={ov.remotes}
          columns={REMOTE_COLUMNS}
          getRowId={(r) => r.name}
          empty={<EmptyState title={t('git.noRemotes')} />}
          className="min-h-0 flex-1"
        />
      </Panel>
    </PanelLayout>
  );
}

function CiTab({
  sessionId,
  tabId,
  repo,
  ov,
}: {
  sessionId: string;
  tabId: string;
  repo: string;
  ov: GitOverview;
}) {
  const { view } = useServerFiles(sessionId);
  const spec = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ?? null;
  });
  const browserId = view.browser?.id ?? null;
  const open = (rel: string) => {
    if (!browserId) return;
    const path = `${ov.root.replace(/\/$/, '')}/${rel}`;
    editInServer(tabId, sessionId, {
      side: 'remote',
      browserId,
      path,
      name: rel.slice(rel.lastIndexOf('/') + 1),
      where: spec ? `Сервер «${specLabel(spec)}»` : '',
    });
  };
  return (
    // The CI files on top (their own height, at most a third — then they scroll), the
    // pipelines fill the rest.
    <PanelLayout>
      <Panel
        title={t('git.ciFiles')}
        description={ov.ci.length > 0 ? String(ov.ci.length) : undefined}
        padded={ov.ci.length === 0}
        scroll
        className="max-h-[33%] shrink-0"
      >
        {ov.ci.length === 0 ? (
          <p className="text-body text-muted-foreground">{t('git.noCiFiles')}</p>
        ) : (
          <div role="list" className="flex flex-col py-1">
            {ov.ci.map((f) => (
              <ListRow
                role="listitem"
                key={f.path}
                trailing={
                  <Button disabled={!browserId} onClick={() => open(f.path)}>
                    {t('git.openInEditor')}
                  </Button>
                }
              >
                <Badge variant="secondary" className="shrink-0">
                  {t(`git.ci.${f.system}` as MessageKey)}
                </Badge>
                <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
              </ListRow>
            ))}
          </div>
        )}
      </Panel>
      <CiPanel sessionId={sessionId} repo={repo} ov={ov} />
    </PanelLayout>
  );
}
