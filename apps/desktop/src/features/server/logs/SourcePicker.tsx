import { useMemo, useState, type ReactNode } from 'react';
import {
  Archive,
  Boxes,
  ChevronRight,
  Container,
  FileText,
  FilterX,
  Lock,
  RefreshCw,
  ScrollText,
  SearchX,
  SquareChartGantt,
} from 'lucide-react';
import type {
  LogFile,
  LogSource,
  ServerCapabilities,
  TimeSpec,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { ListRow } from '../../../shared/ui/list-row';
import { SearchInput } from '../../../shared/ui/search-input';
import { FormSkeleton, TableSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { bytes } from '../../metrics/format';
import { dockerApi } from '../docker/api';
import { describeServerError, useLoad } from '../docker/shared';
import { useSudoChoice } from '../sudo';
import { logsApi } from './api';
import type { SourceSpec } from './store';

const TAILS = ['100', '500', '1000', '5000', '20000'] as const;
const SINCE = ['', '15', '60', '360', '1440', '10080'] as const;
const PRIORITIES = ['', '0', '1', '2', '3', '4', '5', '6', '7'] as const;

const sinceLabel = (m: (typeof SINCE)[number]) =>
  m === ''
    ? t('logs.since.any')
    : t('logs.since.ago', {
        n:
          Number(m) >= 1440
            ? `${Number(m) / 1440} ${t('logs.unit.d')}`
            : Number(m) >= 60
              ? `${Number(m) / 60} ${t('logs.unit.h')}`
              : `${m} ${t('logs.unit.m')}`,
      });

/**
 * Where logs come from (ТЗ §12 «Источники»): the systemd journal (all or one
 * service, by priority), files under /var/log or any path (nginx,
 * applications), Docker containers and Compose projects. How much history
 * and whether to follow is chosen here; a source opens in a new tab or joins
 * the current one (merged by time).
 */
export function SourcePicker({
  sessionId,
  caps,
  canMerge,
  onOpen,
}: {
  sessionId: string;
  caps: ServerCapabilities;
  canMerge: boolean;
  onOpen: (spec: SourceSpec, merge: boolean) => void;
}) {
  const sudo = useSudoChoice(sessionId);
  const [tail, setTail] = useState<(typeof TAILS)[number]>('500');
  const [follow, setFollow] = useState(true);
  const [since, setSince] = useState<(typeof SINCE)[number]>('');
  const [merge, setMerge] = useState(false);
  const [query, setQuery] = useState('');
  const [customPath, setCustomPath] = useState('');
  const [unit, setUnit] = useState('');
  const [priority, setPriority] = useState<(typeof PRIORITIES)[number]>('');
  const [unitsWanted, setUnitsWanted] = useState(false);

  const sources = useLoad(sessionId, 'logs.sources', () => logsApi.sources(sessionId));
  const units = useLoad(sessionId, `logs.units:${unitsWanted}:${sudo.mode}`, () =>
    unitsWanted ? logsApi.journalUnits(sessionId, sudo) : Promise.resolve([] as string[]),
  );
  const dockerOk = caps.docker.installed;
  const containers = useLoad(sessionId, `logs.containers:${dockerOk}:${sudo.mode}`, () =>
    dockerOk ? dockerApi.containers(sessionId, sudo) : Promise.resolve([]),
  );
  const projects = useLoad(sessionId, `logs.compose:${dockerOk}:${sudo.mode}`, () =>
    dockerOk ? dockerApi.composeProjects(sessionId, sudo) : Promise.resolve([]),
  );

  const sinceSpec: TimeSpec | null = since ? { type: 'ago', minutes: Number(since) } : null;
  const open = (source: LogSource, title: string, opts?: { follow?: boolean }) =>
    onOpen(
      {
        source,
        title,
        tail: Number(tail),
        follow: opts?.follow ?? follow,
        since: source.type === 'file' ? null : sinceSpec,
        until: null,
      },
      merge && canMerge,
    );

  // One search over every kind of source (files, containers, Compose projects, units).
  const q = query.trim().toLowerCase();
  const hit = (...texts: (string | null | undefined)[]) =>
    !q || texts.some((x) => !!x && x.toLowerCase().includes(q));
  const files = useMemo(() => {
    const qq = query.trim().toLowerCase();
    return (sources.data?.files ?? []).filter(
      (f) => !f.binary && (!qq || f.path.toLowerCase().includes(qq)),
    );
  }, [sources.data, query]);
  const shownContainers = (containers.data ?? []).filter((c) => hit(c.name, c.image));
  const shownProjects = (projects.data ?? []).filter((p) => hit(p.name));
  const shownUnits = (units.data ?? []).filter((u) => hit(u));

  const journal = sources.data?.journal ?? 'none';
  const validPath = customPath.startsWith('/') && !customPath.includes('\n');

  const firstLoad = sources.loading && !sources.data;
  // Rows of a list as long as the list: a table skeleton of its two columns (name, size).
  const listSkeleton = (rows: number) => (
    <TableSkeleton
      header={false}
      rows={rows}
      columns={[{ grow: 1 }, { width: 72 }]}
      className="flex-none"
    />
  );

  return (
    // The picker scrolls as one column (one scroll bar): its lists are not boxes of
    // their own with a second scroll bar inside.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto text-body">
      <div className="shrink-0 border-b border-border p-(--pad-x)">
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={t('ui3.system.logs.findSource')}
          className="w-full"
        />
      </div>
      <details className="group shrink-0 border-b border-border" open>
        <summary className="flex h-(--h-md) cursor-default items-center gap-1 px-(--pad-x) text-caption font-semibold tracking-wide text-muted-foreground uppercase select-none hover:text-foreground">
          <ChevronRight
            aria-hidden
            className="size-(--icon-sm) transition-transform group-open:rotate-90"
          />
          {t('ui3.system.logs.sourceOptions')}
        </summary>
        <div className="flex flex-col gap-2 px-(--pad-x) pb-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex min-w-0 flex-col gap-1 text-caption text-muted-foreground">
              {t('logs.tail')}
              <Choice
                value={tail}
                onChange={setTail}
                options={TAILS.map((v) => ({ value: v, label: v }))}
              />
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-caption text-muted-foreground">
              {t('logs.since')}
              <Choice
                value={since}
                onChange={setSince}
                options={SINCE.map((v) => ({ value: v, label: sinceLabel(v) }))}
              />
            </label>
          </div>
          <label className="flex min-h-(--h-control) items-center gap-2 text-caption">
            <ToggleSwitch checked={follow} onChange={setFollow} />
            {t('logs.follow')}
          </label>
          <label
            className={cn(
              'flex min-h-(--h-control) items-center gap-2 text-caption',
              !canMerge && 'opacity-50',
            )}
            title={canMerge ? undefined : t('logs.mergeNoTab')}
          >
            <ToggleSwitch checked={merge && canMerge} onChange={setMerge} disabled={!canMerge} />
            {t('logs.merge')}
          </label>
        </div>
      </details>

      <Group title={t('logs.src.journal')} icon={<SquareChartGantt className="size-(--icon-sm)" />}>
        <div className="flex flex-col gap-2 px-(--pad-x) pb-3">
          {firstLoad ? (
            <FormSkeleton fields={1} className="p-0" />
          ) : sources.error && !sources.data ? null : journal === 'none' ? (
            <p className="text-caption text-muted-foreground">{t('logs.noJournal')}</p>
          ) : (
            <>
              {journal === 'own' && sudo.mode === 'none' && (
                <p className="text-caption text-warning-foreground dark:text-warning">
                  {t('logs.journalOwn')}
                </p>
              )}
              <div className="flex items-end gap-2">
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-caption text-muted-foreground">
                  {t('logs.unit')}
                  {unitsWanted && units.data?.length ? (
                    <Choice
                      value={unit}
                      onChange={setUnit}
                      options={[
                        { value: '', label: t('logs.allUnits') },
                        ...(shownUnits.includes(unit) || !unit
                          ? []
                          : [{ value: unit, label: unit }]),
                        ...shownUnits.map((u) => ({ value: u, label: u })),
                      ]}
                    />
                  ) : (
                    <Input
                      value={unit}
                      placeholder="nginx.service"
                      spellCheck={false}
                      onChange={(e) => setUnit(e.target.value.trim())}
                      onFocus={() => setUnitsWanted(true)}
                    />
                  )}
                </label>
                <label className="flex w-28 shrink-0 flex-col gap-1 text-caption text-muted-foreground">
                  {t('logs.priority')}
                  <Choice
                    value={priority}
                    onChange={setPriority}
                    options={PRIORITIES.map((p) => ({
                      value: p,
                      label:
                        p === '' ? t('logs.anyPriority') : t(`logs.prio.${p}` as 'logs.prio.0'),
                    }))}
                  />
                </label>
              </div>
              {units.error ? (
                <p className="text-caption text-destructive">{describeServerError(units.error)}</p>
              ) : null}
              <Button
                icon={<ScrollText size={16} />}
                disabled={!!unit && !/^[\w@.:-]+$/.test(unit)}
                onClick={() =>
                  open(
                    {
                      type: 'journal',
                      unit: unit || null,
                      priority: priority === '' ? null : Number(priority),
                    },
                    unit ? unit : t('logs.src.journal'),
                  )
                }
              >
                {t('logs.openJournal')}
              </Button>
              {sources.data?.journalUsage && (
                <p className="text-caption text-muted-foreground">{sources.data.journalUsage}</p>
              )}
            </>
          )}
        </div>
      </Group>

      <Group
        title={t('logs.src.files')}
        icon={<FileText className="size-(--icon-sm)" />}
        action={
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={sources.loading ? 'animate-spin' : undefined} />}
            onClick={sources.reload}
          />
        }
      >
        <div className="flex gap-2 px-(--pad-x) pb-2">
          <Input
            placeholder={t('logs.customPath')}
            aria-label={t('logs.customPath')}
            spellCheck={false}
            className="min-w-0 flex-1"
            value={customPath}
            onChange={(e) => setCustomPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && validPath)
                open({ type: 'file', path: customPath.trim() }, customPath.trim());
            }}
          />
          <Button
            disabled={!validPath}
            onClick={() => open({ type: 'file', path: customPath.trim() }, customPath.trim())}
          >
            {t('logs.openFile')}
          </Button>
        </div>
        {sources.error ? (
          // Not readable (journald or /var/log closed to this user): the reason and a retry;
          // the sudo choice above the list is the way in — never switched on by itself.
          <ErrorState
            variant="inline"
            title={describeServerError(sources.error)}
            onRetry={sources.reload}
            retrying={sources.loading}
            className="mx-(--pad-x) mb-2"
          />
        ) : null}
        {firstLoad ? (
          listSkeleton(8)
        ) : (
          <ul className="flex flex-col pb-2" aria-label={t('logs.src.files')}>
            {files.map((f) => (
              <FileItem
                key={f.path}
                f={f}
                needsSudo={!f.readable && sudo.mode === 'none'}
                onOpen={() =>
                  open({ type: 'file', path: f.path }, f.path.replace(/^\/var\/log\//, ''), {
                    follow: f.compressed ? false : undefined,
                  })
                }
              />
            ))}
            {!files.length &&
              sources.data &&
              (q ? (
                <NoMatch onReset={() => setQuery('')} />
              ) : (
                <li className="flex h-(--table-row-height) items-center px-(--pad-x) text-caption text-muted-foreground">
                  {t('logs.noFiles')}
                </li>
              ))}
          </ul>
        )}
        {sources.data?.filesTruncated && (
          <p className="px-(--pad-x) pb-3 text-caption text-muted-foreground">
            {t('logs.filesTruncated')}
          </p>
        )}
      </Group>

      {dockerOk && (
        <Group
          title={t('logs.src.docker')}
          icon={<Container className="size-(--icon-sm)" />}
          action={
            <IconButton
              label={t('caps.refresh')}
              icon={<RefreshCw className={containers.loading ? 'animate-spin' : undefined} />}
              onClick={() => {
                containers.reload();
                projects.reload();
              }}
            />
          }
        >
          {containers.error ? (
            <ErrorState
              variant="inline"
              title={describeServerError(containers.error)}
              onRetry={() => {
                containers.reload();
                projects.reload();
              }}
              retrying={containers.loading}
              className="mx-(--pad-x) mb-2"
            />
          ) : null}
          {containers.loading && !containers.data ? (
            listSkeleton(4)
          ) : (
            <ul className="flex flex-col pb-2" aria-label={t('logs.src.docker')}>
              {shownContainers.map((c) => (
                <li key={c.id}>
                  <SourceRow
                    icon={
                      <StatusIndicator
                        status={c.state === 'running' ? 'ok' : 'stopped'}
                        title={c.status}
                      />
                    }
                    title={`${c.image} · ${c.status}`}
                    onOpen={() => open({ type: 'container', id: c.id }, c.name)}
                  >
                    <span className="truncate">{c.name}</span>
                  </SourceRow>
                </li>
              ))}
              {containers.data?.length === 0 && (
                <li className="flex h-(--table-row-height) items-center px-(--pad-x) text-caption text-muted-foreground">
                  {t('docker.c.none')}
                </li>
              )}
              {!!containers.data?.length && shownContainers.length === 0 && (
                <NoMatch onReset={() => setQuery('')} />
              )}
            </ul>
          )}
          {shownProjects.length > 0 && (
            <>
              <p className="flex items-center gap-1 px-(--pad-x) text-caption font-medium text-muted-foreground">
                <Boxes className="size-(--icon-sm)" aria-hidden /> {t('docker.tab.compose')}
              </p>
              <ul className="flex flex-col pb-2" aria-label={t('docker.tab.compose')}>
                {shownProjects.map((p) => (
                  <li key={p.name}>
                    <SourceRow
                      icon={<Boxes className="size-(--icon)" aria-hidden />}
                      title={p.name}
                      onOpen={() => open({ type: 'compose', project: p.name }, p.name)}
                    >
                      <span className="truncate">{p.name}</span>
                    </SourceRow>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Group>
      )}
    </div>
  );
}

function Group({
  title,
  icon,
  action,
  children,
}: {
  title: string;
  icon: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    // The group's caption row, then its form (padded) and its list (rows edge to edge).
    <section aria-label={title} className="flex flex-col border-b border-border">
      <h3 className="flex h-(--h-md) items-center gap-1 px-(--pad-x) text-caption font-semibold tracking-wide text-muted-foreground uppercase">
        {icon}
        <span className="flex-1">{title}</span>
        {/* A caption-row action: row-sized, as in a list row. */}
        <ControlSizeProvider size="sm">{action}</ControlSizeProvider>
      </h3>
      {children}
    </section>
  );
}

/** «Nothing found by the search» in a source list (not «no sources»): the search can be reset. */
function NoMatch({ onReset }: { onReset: () => void }) {
  return (
    <li>
      <EmptyState
        icon={<SearchX />}
        title={t('ui3.system.logs.noMatch')}
        fill={false}
        action={
          <Button icon={<FilterX size={16} />} onClick={onReset}>
            {t('ui4.logs.resetFilters')}
          </Button>
        }
      />
    </li>
  );
}

/** One source in a list: a list row (the table row's height, hover and focus). */
function SourceRow({
  icon,
  title,
  onOpen,
  children,
}: {
  icon: ReactNode;
  title: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <ListRow
      role="button"
      tabIndex={0}
      icon={icon}
      title={title}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      className="cursor-default"
    >
      {children}
    </ListRow>
  );
}

function FileItem({
  f,
  needsSudo,
  onOpen,
}: {
  f: LogFile;
  needsSudo: boolean;
  onOpen: () => void;
}) {
  return (
    <li>
      <SourceRow
        icon={f.compressed ? <Archive aria-hidden /> : <FileText aria-hidden />}
        title={[f.path, f.size !== null ? bytes(f.size) : '', needsSudo ? t('logs.needsSudo') : '']
          .filter(Boolean)
          .join(' · ')}
        onOpen={onOpen}
      >
        <span className={cn('min-w-0 flex-1 truncate', needsSudo && 'text-muted-foreground')}>
          {f.path.replace(/^\/var\/log\//, '')}
        </span>
        {needsSudo && (
          <Lock
            className="size-(--icon-sm) shrink-0 text-muted-foreground"
            aria-label={t('logs.needsSudo')}
          />
        )}
        <span className="shrink-0 text-caption text-muted-foreground tabular-nums">
          {f.size !== null ? bytes(f.size) : ''}
        </span>
      </SourceRow>
    </li>
  );
}
