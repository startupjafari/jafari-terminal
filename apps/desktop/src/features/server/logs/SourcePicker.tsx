import { useMemo, useState, type ReactNode } from 'react';
import {
  Archive,
  Boxes,
  ChevronRight,
  Container,
  FileText,
  Lock,
  RefreshCw,
  ScrollText,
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
import { Input } from '../../../shared/ui/input';
import { SearchInput } from '../../../shared/ui/search-input';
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

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto text-body">
      <div className="shrink-0 border-b border-border p-3">
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={t('ui3.system.logs.findSource')}
          className="w-full"
        />
      </div>
      <details className="group shrink-0 border-b border-border" open>
        <summary className="flex h-(--h-md) cursor-default items-center gap-1 px-3 text-caption font-semibold tracking-wide text-muted-foreground uppercase select-none hover:text-foreground">
          <ChevronRight
            aria-hidden
            className="size-(--icon-sm) transition-transform group-open:rotate-90"
          />
          {t('ui3.system.logs.sourceOptions')}
        </summary>
        <div className="flex flex-col gap-2 px-3 pb-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-caption text-muted-foreground">
              {t('logs.tail')}
              <Choice
                size="sm"
                value={tail}
                onChange={setTail}
                options={TAILS.map((v) => ({ value: v, label: v }))}
              />
            </label>
            <label className="flex flex-col gap-1 text-caption text-muted-foreground">
              {t('logs.since')}
              <Choice
                size="sm"
                value={since}
                onChange={setSince}
                options={SINCE.map((v) => ({ value: v, label: sinceLabel(v) }))}
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-caption">
            <ToggleSwitch checked={follow} onChange={setFollow} />
            {t('logs.follow')}
          </label>
          <label
            className={cn('flex items-center gap-2 text-caption', !canMerge && 'opacity-50')}
            title={canMerge ? undefined : t('logs.mergeNoTab')}
          >
            <ToggleSwitch checked={merge && canMerge} onChange={setMerge} disabled={!canMerge} />
            {t('logs.merge')}
          </label>
        </div>
      </details>

      <Group title={t('logs.src.journal')} icon={<SquareChartGantt className="size-(--icon-sm)" />}>
        {sources.loading && !sources.data ? (
          <p className="text-caption text-muted-foreground">{t('live.loading')}</p>
        ) : journal === 'none' ? (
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
                    size="sm"
                    value={unit}
                    onChange={setUnit}
                    options={[
                      { value: '', label: t('logs.allUnits') },
                      ...(shownUnits.includes(unit) || !unit ? [] : [{ value: unit, label: unit }]),
                      ...shownUnits.map((u) => ({ value: u, label: u })),
                    ]}
                  />
                ) : (
                  <Input
                    size="sm"
                    value={unit}
                    placeholder="nginx.service"
                    spellCheck={false}
                    onChange={(e) => setUnit(e.target.value.trim())}
                    onFocus={() => setUnitsWanted(true)}
                  />
                )}
              </label>
              <label className="flex w-28 flex-col gap-1 text-caption text-muted-foreground">
                {t('logs.priority')}
                <Choice
                  size="sm"
                  value={priority}
                  onChange={setPriority}
                  options={PRIORITIES.map((p) => ({
                    value: p,
                    label: p === '' ? t('logs.anyPriority') : t(`logs.prio.${p}` as 'logs.prio.0'),
                  }))}
                />
              </label>
            </div>
            {units.error ? (
              <p className="text-caption text-destructive">{describeServerError(units.error)}</p>
            ) : null}
            <Button
              size="sm"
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
        <div className="flex gap-1">
          <Input
            size="sm"
            placeholder={t('logs.customPath')}
            aria-label={t('logs.customPath')}
            spellCheck={false}
            value={customPath}
            onChange={(e) => setCustomPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && validPath)
                open({ type: 'file', path: customPath.trim() }, customPath.trim());
            }}
          />
          <Button
            size="sm"
            disabled={!validPath}
            onClick={() => open({ type: 'file', path: customPath.trim() }, customPath.trim())}
          >
            {t('logs.openFile')}
          </Button>
        </div>
        {sources.error ? (
          <p className="text-caption text-destructive">{describeServerError(sources.error)}</p>
        ) : null}
        <ul className="flex max-h-72 flex-col overflow-auto" aria-label={t('logs.src.files')}>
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
          {!files.length && sources.data && (
            <li className="text-caption text-muted-foreground">
              {q ? t('ui3.system.logs.noMatch') : t('logs.noFiles')}
            </li>
          )}
        </ul>
        {sources.data?.filesTruncated && (
          <p className="text-caption text-muted-foreground">{t('logs.filesTruncated')}</p>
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
            <p className="text-caption text-destructive">{describeServerError(containers.error)}</p>
          ) : null}
          <ul className="flex max-h-56 flex-col overflow-auto">
            {shownContainers.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="flex h-(--h-sm) w-full items-center gap-2 rounded-sm px-1 text-left hover:bg-accent"
                  onClick={() => open({ type: 'container', id: c.id }, c.name)}
                  title={`${c.image} · ${c.status}`}
                >
                  <StatusIndicator
                    status={c.state === 'running' ? 'ok' : 'stopped'}
                    title={c.status}
                  />
                  <span className="truncate">{c.name}</span>
                </button>
              </li>
            ))}
            {containers.data?.length === 0 && (
              <li className="text-caption text-muted-foreground">{t('docker.c.none')}</li>
            )}
            {!!containers.data?.length && shownContainers.length === 0 && (
              <li className="text-caption text-muted-foreground">{t('ui3.system.logs.noMatch')}</li>
            )}
          </ul>
          {shownProjects.length > 0 && (
            <>
              <p className="mt-1 flex items-center gap-1 text-caption font-medium text-muted-foreground">
                <Boxes className="size-(--icon-sm)" aria-hidden /> {t('docker.tab.compose')}
              </p>
              <ul className="flex flex-col">
                {shownProjects.map((p) => (
                  <li key={p.name}>
                    <button
                      type="button"
                      className="h-(--h-sm) w-full truncate rounded-sm px-1 text-left hover:bg-accent"
                      onClick={() => open({ type: 'compose', project: p.name }, p.name)}
                    >
                      {p.name}
                    </button>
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
    <section aria-label={title} className="flex flex-col gap-2 border-b border-border p-3">
      <h3 className="flex items-center gap-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
        {icon}
        <span className="flex-1">{title}</span>
        {action}
      </h3>
      {children}
    </section>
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
      <button
        type="button"
        onClick={onOpen}
        title={[f.path, f.size !== null ? bytes(f.size) : '', needsSudo ? t('logs.needsSudo') : '']
          .filter(Boolean)
          .join(' · ')}
        className="flex h-(--h-sm) w-full items-center gap-1.5 rounded-sm px-1 text-left hover:bg-accent"
      >
        {f.compressed ? (
          <Archive className="size-(--icon-sm) shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <FileText className="size-(--icon-sm) shrink-0 text-muted-foreground" aria-hidden />
        )}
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
      </button>
    </li>
  );
}
