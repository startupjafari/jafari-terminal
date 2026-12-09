import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { RefreshCw, Settings2, Trash2 } from 'lucide-react';
import type {
  CiConfig,
  CiJob,
  CiPipeline,
  CiProvider,
  CiSettings,
  CiStatus,
  GitOverview,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Field, TextInput } from '../../../components/Field';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { TableSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { Panel } from '../../../shared/ui/panel';
import { cn } from '../../../shared/lib/utils';
import { toast } from '../../../stores/toasts';
import { ciApi } from './api';

/** A pipeline's or job's state as a status mark (shape + colour + words). */
const CI_STATUS: Record<CiStatus, Status> = {
  success: 'ok',
  failed: 'error',
  running: 'connecting',
  pending: 'unknown',
  canceled: 'stopped',
  skipped: 'stopped',
  manual: 'warning',
  unknown: 'unknown',
};

function StatusBadge({ status }: { status: CiStatus }) {
  return (
    <StatusIndicator
      status={CI_STATUS[status]}
      label={t(`ci.status.${status}` as MessageKey)}
      className="shrink-0"
    />
  );
}

function duration(secs: number | null): string {
  if (secs === null) return '—';
  const m = Math.floor(secs / 60);
  return m > 0 ? `${m} мин ${secs % 60} с` : `${secs} с`;
}

function when(secs: number | null): string {
  return secs ? new Date(secs * 1000).toLocaleString() : '';
}

function describeCiError(e: unknown): string {
  const err = toIpcError(e);
  const key: Record<string, MessageKey> = {
    'ci.no_curl': 'ci.err.noCurl',
    'ci.unauthorized': 'ci.err.unauthorized',
    'ci.not_found': 'ci.err.notFound',
    'ci.unreachable': 'ci.err.unreachable',
    'ci.http_error': 'ci.err.http',
    'ci.bad_answer': 'ci.err.badAnswer',
  };
  const k = key[err.code];
  return k ? `${t(k)}\n${err.message}`.trim() : describeError(e);
}

/**
 * Pipelines, jobs (stages) and job logs of the repository's CI through the
 * provider's official API (ТЗ §20). The request runs on the server with its
 * curl; the token stays in the secret store and goes to curl on stdin.
 */
export function CiPanel({
  sessionId,
  repo,
  ov,
}: {
  sessionId: string;
  repo: string;
  ov: GitOverview;
}) {
  const remoteUrl =
    (ov.remotes.find((r) => r.name === 'origin') ?? ov.remotes[0])?.fetchUrl ?? null;
  const [settings, setSettings] = useState<CiSettings | null>(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      ciApi.settings(sessionId, repo, remoteUrl).then(
        (s) => {
          setSettings(s);
          setError(null);
        },
        (e: unknown) => setError(describeCiError(e)),
      ),
    [sessionId, repo, remoteUrl],
  );

  useEffect(() => {
    void load();
  }, [load]);

  if (error)
    return (
      <Panel padded className="min-h-0 flex-1">
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.ciFailed')}
          message={<span className="whitespace-pre-wrap">{error}</span>}
          onRetry={() => void load()}
        />
      </Panel>
    );
  if (!settings)
    return (
      <Panel aria-label={t('ci.pipelines')} className="min-h-0 flex-1">
        <TableSkeleton columns={[{ width: 120 }, { width: 70 }, { grow: 1 }, { width: 140 }]} />
      </Panel>
    );

  if (!settings.config || editing) {
    return (
      <CiForm
        sessionId={sessionId}
        repo={repo}
        initial={settings.config ?? settings.suggestion}
        existing={!!settings.config}
        onDone={() => {
          setEditing(false);
          void load();
        }}
        onCancel={settings.config ? () => setEditing(false) : undefined}
      />
    );
  }
  return (
    <Pipelines
      sessionId={sessionId}
      repo={repo}
      config={settings.config}
      onEdit={() => setEditing(true)}
      onRemoved={() => void load()}
    />
  );
}

const PROVIDERS: { value: CiProvider; label: string }[] = [
  { value: 'github', label: 'GitHub Actions' },
  { value: 'gitlab', label: 'GitLab CI/CD' },
  { value: 'jenkins', label: 'Jenkins' },
];

function CiForm({
  sessionId,
  repo,
  initial,
  existing,
  onDone,
  onCancel,
}: {
  sessionId: string;
  repo: string;
  initial: CiConfig | null;
  existing: boolean;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const [provider, setProvider] = useState<CiProvider>(initial?.provider ?? 'github');
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? 'https://api.github.com');
  const [project, setProject] = useState(initial?.project ?? '');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const changeProvider = (p: CiProvider) => {
    setProvider(p);
    if (p === 'github') setBaseUrl('https://api.github.com');
    else if (baseUrl === 'https://api.github.com') setBaseUrl('https://');
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await ciApi.save(sessionId, repo, {
        provider,
        baseUrl,
        project,
        // Empty while editing: keep the stored token.
        token: token ? token : existing ? null : '',
      });
      toast.success(t('ci.saved'));
      onDone();
    } catch (err) {
      toast.error(describeCiError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title={t('ci.setup')}
      description={t('ci.setupHint')}
      padded
      scroll
      className="min-h-0 flex-1"
    >
      {/* Two columns in a wide window instead of a narrow column with an empty right half. */}
      <form
        onSubmit={(e) => void save(e)}
        className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2"
      >
        <Field label={t('ci.provider')}>
          {(id) => (
            <Choice id={id} value={provider} onChange={changeProvider} options={PROVIDERS} />
          )}
        </Field>
        <Field label={t('ci.baseUrl')} hint={t(`ci.baseUrlHint.${provider}` as MessageKey)}>
          {(id) => (
            <TextInput
              id={id}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              spellCheck={false}
            />
          )}
        </Field>
        <Field label={t('ci.project')} hint={t(`ci.projectHint.${provider}` as MessageKey)}>
          {(id) => (
            <TextInput
              id={id}
              value={project}
              onChange={(e) => setProject(e.target.value)}
              spellCheck={false}
            />
          )}
        </Field>
        <Field
          label={t('ci.token')}
          hint={existing ? t('ci.tokenKeep') : t(`ci.tokenHint.${provider}` as MessageKey)}
        >
          {(id) => (
            <TextInput
              id={id}
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          )}
        </Field>
        <div className="flex gap-2 lg:col-span-2">
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!project.trim() || !baseUrl.trim()}
          >
            {t('ci.save')}
          </Button>
          {onCancel && (
            <Button type="button" onClick={onCancel}>
              {t('confirm.cancel')}
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}

function Pipelines({
  sessionId,
  repo,
  config,
  onEdit,
  onRemoved,
}: {
  sessionId: string;
  repo: string;
  config: CiConfig;
  onEdit: () => void;
  onRemoved: () => void;
}) {
  const [pipelines, setPipelines] = useState<CiPipeline[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pipeline, setPipeline] = useState<string | null>(null);

  const fetchPipelines = useCallback(
    () =>
      ciApi
        .pipelines(sessionId, repo)
        .then(
          (p) => {
            setPipelines(p);
            setError(null);
          },
          (e: unknown) => setError(describeCiError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, repo],
  );

  useEffect(() => {
    void fetchPipelines();
  }, [fetchPipelines]);

  const load = () => {
    setLoading(true);
    return fetchPipelines();
  };

  const remove = async () => {
    try {
      await ciApi.remove(sessionId, repo);
      onRemoved();
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  const columns = useMemo<DataTableColumn<CiPipeline>[]>(
    () => [
      {
        id: 'status',
        header: t('ci.col.status'),
        width: 120,
        cell: (p) => <StatusBadge status={p.status} />,
      },
      { id: 'number', header: '#', width: 70, align: 'end', cell: (p) => p.number ?? p.id },
      {
        id: 'name',
        header: t('ci.col.name'),
        width: 240,
        grow: true,
        maxWidth: 520,
        cell: (p) => p.name,
        cellTitle: (p) => p.name,
      },
      { id: 'ref', header: t('ci.col.ref'), width: 140, cell: (p) => p.gitRef, optional: true },
      {
        id: 'sha',
        header: t('git.col.commit'),
        width: 84,
        optional: true,
        cell: (p) => <span className="font-mono text-mono">{p.sha.slice(0, 8)}</span>,
      },
      {
        id: 'started',
        header: t('ci.col.started'),
        width: 150,
        cell: (p) => when(p.startedAt),
        optional: true,
      },
      {
        id: 'duration',
        header: t('ci.col.duration'),
        width: 100,
        align: 'end',
        cell: (p) => duration(p.durationSecs),
        optional: true,
      },
    ],
    [],
  );

  // The pipelines fill the area; the selected one's jobs and log beside them.
  return (
    <DetailsSplit
      direction="horizontal"
      id="git.ci.jobs"
      defaultSize={440}
      minSize={280}
      minOtherSize={320}
      details={
        pipeline && (
          <Jobs
            key={pipeline}
            sessionId={sessionId}
            repo={repo}
            pipeline={pipeline}
            provider={config.provider}
          />
        )
      }
    >
      <Panel
        aria-label={t('ci.pipelines')}
        className="min-h-0 flex-1"
        title={PROVIDERS.find((p) => p.value === config.provider)?.label}
        description={
          <>
            {config.project} · {config.baseUrl}
            {!config.hasToken && (
              <Badge variant="secondary" className="ml-2">
                {t('ci.noToken')}
              </Badge>
            )}
          </>
        }
        actions={
          <>
            <IconButton
              label={t('caps.refresh')}
              icon={<RefreshCw className={cn('size-(--icon)', loading && 'animate-spin')} />}
              onClick={() => void load()}
            />
            <IconButton
              label={t('ci.edit')}
              icon={<Settings2 className="size-(--icon)" />}
              onClick={onEdit}
            />
            <IconButton
              label={t('ci.remove')}
              icon={<Trash2 className="size-(--icon)" />}
              onClick={() => void remove()}
            />
          </>
        }
      >
        <DataTable
          label={t('ci.pipelines')}
          tableId="ci.pipelines"
          rows={pipelines ?? []}
          columns={columns}
          getRowId={(p) => p.id}
          selected={pipeline ? [pipeline] : []}
          focused={pipeline}
          // The jobs follow the selection; Ctrl+click clears it (and them).
          onSelectionChange={(sel, f) =>
            setPipeline(sel.length === 0 ? null : f && sel.includes(f) ? f : sel[0]!)
          }
          loading={loading}
          error={error}
          onRetry={() => void load()}
          empty={<EmptyState title={t('ci.noPipelines')} />}
          className="min-h-0 flex-1"
        />
      </Panel>
    </DetailsSplit>
  );
}

function Jobs({
  sessionId,
  repo,
  pipeline,
  provider,
}: {
  sessionId: string;
  repo: string;
  pipeline: string;
  provider: CiProvider;
}) {
  const [jobs, setJobs] = useState<CiJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<string | null>(null);
  const [log, setLog] = useState<{ text: string; truncated: boolean } | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [logLoading, setLogLoading] = useState(false);

  useEffect(() => {
    let live = true;
    ciApi
      .jobs(sessionId, repo, pipeline)
      .then((j) => live && setJobs(j))
      .catch((e: unknown) => live && setError(describeCiError(e)));
    return () => {
      live = false;
    };
  }, [sessionId, repo, pipeline]);

  const openLog = async (jobId: string) => {
    setJob(jobId);
    setLog(null);
    setLogError(null);
    setLogLoading(true);
    try {
      setLog(await ciApi.log(sessionId, repo, pipeline, jobId));
    } catch (e) {
      setLogError(describeCiError(e));
    } finally {
      setLogLoading(false);
    }
  };

  // Jenkins: stage logs are not separate; the build's console is the log.
  const jenkins = provider === 'jenkins';

  return (
    <Panel
      aria-label={t('ci.jobs')}
      title={t('ci.jobs')}
      padded
      className="min-h-0 flex-1"
      bodyClassName="gap-2"
    >
      {error && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.git.ciFailed')}
          message={<span className="whitespace-pre-wrap">{error}</span>}
        />
      )}
      {!jobs && !error && <TextSkeleton lines={4} className="flex-none p-0" />}
      {jobs && jobs.length === 0 && <EmptyState fill={false} title={t('ci.noJobs')} />}
      {jobs && jobs.length > 0 && (
        // The jobs scroll on their own (at most half the card): the log below gets the rest.
        <ul
          className={cn('flex shrink-0 flex-col gap-1 overflow-y-auto', log && 'max-h-[50%]')}
          aria-label={t('ci.jobs')}
        >
          {jobs.map((j) => (
            <li
              key={j.id}
              className="flex flex-col gap-0.5 rounded-lg border border-border px-2 py-1 text-body"
            >
              <div className="flex h-(--table-row-height) items-center gap-2">
                <StatusBadge status={j.status} />
                {j.stage && !jenkins && <Badge variant="outline">{j.stage}</Badge>}
                <span className="min-w-0 flex-1 truncate">{j.name}</span>
                <span className="text-caption text-muted-foreground">
                  {duration(j.durationSecs)}
                </span>
                {!jenkins && (
                  <Button
                    size="sm"
                    variant="secondary"
                    busy={logLoading && job === j.id}
                    onClick={() => void openLog(j.id)}
                  >
                    {t('ci.log')}
                  </Button>
                )}
              </div>
              {j.steps.length > 0 && (
                <ol className="ml-4 flex flex-wrap gap-1">
                  {j.steps.map((s, i) => (
                    <li key={i} className="flex items-center gap-1 text-caption">
                      <StatusBadge status={s.status} /> {s.name}
                    </li>
                  ))}
                </ol>
              )}
            </li>
          ))}
        </ul>
      )}
      {jenkins && (
        <Button className="self-start" busy={logLoading} onClick={() => void openLog('')}>
          {t('ci.consoleLog')}
        </Button>
      )}
      {logError && (
        <p role="alert" className="text-body text-destructive whitespace-pre-wrap">
          {logError}
        </p>
      )}
      {logLoading && !log && <TextSkeleton lines={12} className="p-0" />}
      {log && (
        <div className="flex min-h-0 flex-1 flex-col gap-1">
          {log.truncated && (
            <p className="text-caption text-muted-foreground">{t('ci.logTruncated')}</p>
          )}
          <pre
            aria-label={t('ci.log')}
            className="min-h-0 flex-1 overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap select-text"
          >
            {log.text}
          </pre>
        </div>
      )}
    </Panel>
  );
}
