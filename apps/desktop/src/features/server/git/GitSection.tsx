import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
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
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Textarea } from '../../../shared/ui/textarea';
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
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <GitBranchIcon aria-hidden className="size-(--icon) text-muted-foreground" />
        <Choice
          size="md"
          className="max-w-[32rem] min-w-48"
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
          icon={<RefreshCw className={cn("size-(--icon)", searching && 'animate-spin')} />}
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
          <form onSubmit={(e) => void add(e)} className="ml-auto flex items-center gap-1">
            <Input
              size="sm"
              value={addPath}
              onChange={(e) => setAddPath(e.target.value)}
              placeholder={t('git.addPlaceholder')}
              aria-label={t('git.addPath')}
              className="w-64"
              spellCheck={false}
            />
            <Button size="sm" type="submit" icon={<Plus className="size-(--icon)" />} disabled={!addPath.trim()}>
              {t('git.add')}
            </Button>
          </form>
        )}
      </div>
      {discovery?.truncated && (
        <p role="status" className="border-b border-border bg-warning/10 px-3 py-1 text-sm">
          {t('git.searchTruncated')}
        </p>
      )}
      {discoverError && (
        <p
          role="alert"
          className="border-b border-border bg-destructive/10 px-3 py-1 text-sm whitespace-pre-wrap"
        >
          {discoverError}
        </p>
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
      ) : (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<GitBranchIcon />}
            title={searching ? t('git.searching') : t('git.noRepos')}
            description={searching ? undefined : t('git.noReposHint')}
          />
        </div>
      )}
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
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<AlertTriangle />}
          title={t('git.openFailed')}
          description={error}
          action={
            <Button size="sm" onClick={() => void reload()}>
              {t('caps.retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!ov) {
    return <p className="p-4 text-sm text-muted-foreground">{t('git.loading')}</p>;
  }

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
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-sm">
        <span className="font-medium">
          {ov.branch ?? t('git.detached', { oid: ov.head?.slice(0, 8) ?? '' })}
        </span>
        {ov.upstream && (
          <span className="text-muted-foreground">
            → {ov.upstream}
            {ov.ahead > 0 && ` ↑${ov.ahead}`}
            {ov.behind > 0 && ` ↓${ov.behind}`}
          </span>
        )}
        {ov.state !== 'clean' && (
          <Badge variant="destructive">{t(`git.state.${ov.state}` as MessageKey)}</Badge>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            icon={<RefreshCw className="size-(--icon)" />}
            busy={busy}
            onClick={() =>
              void act((c) => gitApi.sync(sessionId, repo, 'fetch', null, c), 'git.fetched')
            }
          >
            Fetch
          </Button>
          <Button
            size="sm"
            icon={<ArrowDownToLine className="size-(--icon)" />}
            disabled={busy || !ov.upstream}
            title={ov.upstream ? undefined : t('git.noUpstream')}
            onClick={() =>
              void act((c) => gitApi.sync(sessionId, repo, 'pull', null, c), 'git.pulled')
            }
          >
            Pull
          </Button>
          <Button
            size="sm"
            icon={<ArrowUpFromLine className="size-(--icon)" />}
            disabled={busy || !ov.branch || ov.remotes.length === 0}
            onClick={push}
          >
            Push
          </Button>
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={cn("size-(--icon)", loading && 'animate-spin')} />}
            onClick={() => void reload()}
          />
        </div>
      </div>
      {error && (
        <p
          role="alert"
          className="border-b border-border bg-destructive/10 px-3 py-1 text-sm whitespace-pre-wrap"
        >
          {error}
        </p>
      )}
      <div className="shrink-0 border-b border-border px-2 py-1">
        <SegmentedTabs
          compact
          items={tabs}
          value={tab}
          onChange={setTab}
          aria-label={t('git.tabs')}
        />
      </div>
      <div className="min-h-0 flex-1">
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
  const focus = focused ? byPath.get(focused) : undefined;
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

  return (
    <div className={cn('flex h-full min-h-0', compact ? 'flex-col' : 'flex-row')}>
      <div
        className={cn(
          'flex min-h-0 flex-col border-border',
          compact ? 'h-1/2 border-b' : 'w-[42%] border-r',
        )}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border p-1.5">
          <Button
            size="sm"
            disabled={busy || toStage.length === 0}
            onClick={() =>
              void act((c) => gitApi.files(sessionId, repo, 'stage', toStage, c), 'git.staged')
            }
          >
            {t('git.stage')}
          </Button>
          <Button
            size="sm"
            disabled={busy || toUnstage.length === 0}
            onClick={() =>
              void act(
                (c) => gitApi.files(sessionId, repo, 'unstage', toUnstage, c),
                'git.unstaged',
              )
            }
          >
            {t('git.unstage')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || toDiscard.length === 0}
            onClick={() =>
              void act(
                (c) => gitApi.files(sessionId, repo, 'discard', toDiscard, c),
                'git.discarded',
              )
            }
          >
            {t('git.discard')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || toClean.length === 0}
            onClick={() =>
              void act((c) => gitApi.files(sessionId, repo, 'clean', toClean, c), 'git.cleaned')
            }
          >
            {t('git.clean')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={ov.changes.length === 0}
            onClick={() => setSelected(ov.changes.map((c) => c.path))}
          >
            {t('git.selectAll')}
          </Button>
        </div>
        {ov.changesTruncated && (
          <p role="status" className="bg-warning/10 px-2 py-1 text-sm">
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
            empty={<p className="p-3 text-sm text-muted-foreground">{t('git.clean.none')}</p>}
          />
        </div>
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-border p-2">
          <Textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t('git.messagePlaceholder')}
            aria-label={t('git.message')}
            rows={compact ? 2 : 3}
            spellCheck
          />
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-sm">
              <Checkbox checked={amend} onCheckedChange={(v) => setAmend(v === true)} />
              {t('git.amend')}
            </label>
            <span className="text-caption text-muted-foreground">
              {t('git.stagedCount', { n: stagedCount })}
            </span>
            <Button
              size="sm"
              variant="primary"
              className="ml-auto"
              disabled={busy || !message.trim() || (stagedCount === 0 && !amend)}
              onClick={() => void commit()}
            >
              {t('git.commit')}
            </Button>
          </div>
        </div>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {focus?.staged && focus.unstaged && (
          <div className="flex items-center gap-2 border-b border-border px-2 py-1 text-sm">
            <label className="flex items-center gap-1.5">
              <Checkbox checked={showStaged} onCheckedChange={(v) => setShowStaged(v === true)} />
              {t('git.showStaged')}
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="p-3 text-sm text-destructive whitespace-pre-wrap">
            {error}
          </p>
        )}
        {!focus && <p className="p-3 text-sm text-muted-foreground">{t('git.pickFile')}</p>}
        {focus && diff && !error && <DiffView diff={diff} />}
      </div>
    </div>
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
        width: 360,
        grow: true,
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
        width: 84,
        cell: (c) => <span className="font-mono">{c.oid.slice(0, 8)}</span>,
      },
    ],
    [],
  );

  return (
    <div className={cn('flex h-full min-h-0', compact ? 'flex-col' : 'flex-row')}>
      <div
        className={cn(
          'flex min-h-0 flex-col border-border',
          compact ? 'h-1/2 border-b' : 'w-1/2 border-r',
        )}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border p-1.5 text-sm">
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
          <span className="ml-auto text-caption text-muted-foreground">
            {t('git.commitsShown', { n: commits.length })}
          </span>
        </div>
        {error && (
          <p role="alert" className="p-2 text-sm text-destructive whitespace-pre-wrap">
            {error}
          </p>
        )}
        <div className="min-h-0 flex-1">
          <DataTable
            label={t('git.tab.history')}
            tableId="git.history"
            rows={commits}
            columns={columns}
            getRowId={(c) => c.oid}
            focused={focused}
            selected={focused ? [focused] : []}
            onSelectionChange={(_s, f) => setFocused(f)}
            empty={
              <p className="p-3 text-sm text-muted-foreground">
                {loading ? t('git.loading') : t('git.noCommits')}
              </p>
            }
          />
        </div>
        {more && (
          <Button
            size="sm"
            variant="ghost"
            busy={loading}
            onClick={() => void load(commits.length)}
          >
            {t('git.loadMore')}
          </Button>
        )}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {diffError && (
          <p role="alert" className="p-3 text-sm text-destructive whitespace-pre-wrap">
            {diffError}
          </p>
        )}
        {!focused && <p className="p-3 text-sm text-muted-foreground">{t('git.pickCommit')}</p>}
        {focused && diff && !diffError && <DiffView diff={diff} />}
      </div>
    </div>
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
          b.upstream
            ? `${b.upstream}${b.ahead ? ` ↑${b.ahead}` : ''}${b.behind ? ` ↓${b.behind}` : ''}`
            : '',
      },
      {
        id: 'subject',
        header: t('git.col.subject'),
        width: 260,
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border p-1.5">
        <Button size="sm" disabled={busy || !branch || branch.current} onClick={checkout}>
          {t('git.checkout')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !branch || branch.current || branch.remote}
          onClick={() =>
            branch &&
            void act(
              (c) => gitApi.branchDelete(sessionId, repo, branch.name, c),
              'git.branchDeleted',
            )
          }
        >
          {t('git.deleteBranch')}
        </Button>
        <form onSubmit={(e) => void create(e)} className="ml-auto flex items-center gap-1">
          <Input
            size="sm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('git.newBranch')}
            aria-label={t('git.newBranch')}
            className="w-48"
            spellCheck={false}
          />
          <label className="flex items-center gap-1 text-sm">
            <Checkbox checked={switchTo} onCheckedChange={(v) => setSwitchTo(v === true)} />
            {t('git.switchToIt')}
          </label>
          <Button size="sm" type="submit" icon={<Plus className="size-(--icon)" />} disabled={busy || !name.trim()}>
            {t('git.create')}
          </Button>
        </form>
      </div>
      <div className="min-h-0 flex-1">
        <DataTable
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
          empty={<p className="p-3 text-sm text-muted-foreground">{t('git.noBranches')}</p>}
        />
      </div>
    </div>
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <form
        onSubmit={(e) => void push(e)}
        className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border p-1.5"
      >
        <Input
          size="sm"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t('git.stashMessage')}
          aria-label={t('git.stashMessage')}
          className="w-64"
        />
        <label className="flex items-center gap-1 text-sm">
          <Checkbox checked={untracked} onCheckedChange={(v) => setUntracked(v === true)} />
          {t('git.stashUntracked')}
        </label>
        <Button size="sm" type="submit" disabled={busy}>
          {t('git.stashPush')}
        </Button>
      </form>
      <ul className="min-h-0 flex-1 overflow-auto" aria-label={t('git.tab.stash')}>
        {stashes.length === 0 && (
          <li className="p-3 text-sm text-muted-foreground">{t('git.noStash')}</li>
        )}
        {stashes.map((s) => (
          <li
            key={s.index}
            className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-sm"
          >
            <span className="font-mono text-muted-foreground">{`stash@{${s.index}}`}</span>
            <span className="min-w-0 flex-1 truncate">{s.message}</span>
            <span className="text-caption text-muted-foreground">{when(s.time)}</span>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(
                  (c) => gitApi.stash(sessionId, repo, 'apply', s.index, c),
                  'git.stashApplied',
                )
              }
            >
              {t('git.stashApply')}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(
                  (c) => gitApi.stash(sessionId, repo, 'pop', s.index, c),
                  'git.stashApplied',
                )
              }
            >
              {t('git.stashPop')}
            </Button>
            <IconButton
              label={t('git.stashDrop')}
              icon={<Trash2 className="size-(--icon)" />}
              disabled={busy}
              onClick={() =>
                void act(
                  (c) => gitApi.stash(sessionId, repo, 'drop', s.index, c),
                  'git.stashDropped',
                )
              }
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function RemotesTab({ ov }: { ov: GitOverview }) {
  return (
    <div className="h-full overflow-auto p-3">
      {ov.remotes.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('git.noRemotes')}</p>
      ) : (
        <table className="w-full text-sm" aria-label={t('git.tab.remotes')}>
          <thead>
            <tr className="text-left text-caption text-muted-foreground">
              <th className="py-1 pr-3 font-medium">{t('git.col.remote')}</th>
              <th className="py-1 pr-3 font-medium">Fetch</th>
              <th className="py-1 font-medium">Push</th>
            </tr>
          </thead>
          <tbody>
            {ov.remotes.map((r) => (
              <tr key={r.name} className="border-t border-border">
                <td className="py-1 pr-3 font-medium">{r.name}</td>
                <td className="py-1 pr-3 font-mono text-xs break-all">{r.fetchUrl}</td>
                <td className="py-1 font-mono text-xs break-all">{r.pushUrl}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-3 text-caption text-muted-foreground">{t('git.remotesHint')}</p>
    </div>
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
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <section className="border-b border-border p-3">
        <h3 className="mb-1 text-sm font-medium">{t('git.ciFiles')}</h3>
        {ov.ci.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('git.noCiFiles')}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {ov.ci.map((f) => (
              <li key={f.path} className="flex items-center gap-2 text-sm">
                <Badge variant="secondary">{t(`git.ci.${f.system}` as MessageKey)}</Badge>
                <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
                <Button size="sm" disabled={!browserId} onClick={() => open(f.path)}>
                  {t('git.openInEditor')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <CiPanel sessionId={sessionId} repo={repo} ov={ov} />
    </div>
  );
}
