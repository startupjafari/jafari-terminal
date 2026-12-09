import { useState, type ReactNode } from 'react';
import { Brush, ChevronDown, ChevronRight, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import type {
  DockerCleanupItem,
  DockerCleanupPlan,
  DockerDfRow,
  DockerPruneTarget,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { PanelGrid } from '../../../shared/ui/panel-grid';
import { Skeleton } from '../../../shared/ui/skeleton';
import { Toolbar } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { sameItems } from './model';
import { describeServerError, nameList, runAction } from './shared';

/** `docker system df` row for a group («Images», «Local Volumes», …). */
function dfRow(plan: DockerCleanupPlan, kind: string): DockerDfRow | undefined {
  return plan.disk.find((r) => r.kind.toLowerCase() === kind.toLowerCase());
}

type Risk = 'low' | 'medium' | 'high';

type GroupId = 'dangling' | 'cache' | 'networks' | 'containers' | 'images' | 'volumes';

interface GroupDef {
  id: GroupId;
  title: string;
  risk: Risk;
  /** What exactly goes, and on which condition (the command's own rule). */
  condition: string;
  /** The listed items in a plan; null — Docker does not list them (build cache). */
  items: (p: DockerCleanupPlan) => DockerCleanupItem[] | null;
  /** The estimate, or why there is none. */
  reclaim: (p: DockerCleanupPlan) => { size: string | null; note?: string };
  target: DockerPruneTarget;
  warning?: string;
  option?: ReactNode;
}

const RISK_BADGE = {
  low: 'secondary',
  medium: 'warning',
  high: 'destructive',
} as const;

const RISK_LABEL = {
  low: 'ui3.docker.cl.risk.low',
  medium: 'ui3.docker.cl.risk.medium',
  high: 'ui3.docker.cl.risk.high',
} as const;

/** Major version of `docker info`'s server version («27.3.1» → 27); null when unknown. */
function majorVersion(v: string | undefined): number | null {
  const m = v?.match(/^(\d+)\./);
  return m ? Number(m[1]) : null;
}

/**
 * Docker Cleanup (ТЗ §20): an analysis first — what each prune would remove,
 * listed, with Docker's own estimate of the space (labelled as an estimate)
 * — then one prune per group, safe groups apart from the dangerous ones.
 * Right before a prune the plan is read again: if the group's list changed
 * since it was shown, nothing is removed and the new list is shown instead.
 * Each prune goes through the confirmation with the exact command. Nothing
 * is ever pruned by itself.
 */
export function CleanupTab({
  sessionId,
  sudo,
  dockerVersion,
}: {
  sessionId: string;
  sudo: SudoChoice;
  /** `docker info` server version: how plain `volume prune` behaves. */
  dockerVersion?: string;
}) {
  const [plan, setPlan] = useState<DockerCleanupPlan | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [allCache, setAllCache] = useState(false);
  const [allVolumes, setAllVolumes] = useState(false);
  const [busy, setBusy] = useState<GroupId | null>(null);

  const analyze = async () => {
    setLoading(true);
    setError(null);
    try {
      setPlan(await dockerApi.cleanupPlan(sessionId, sudo));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  };

  const prune = async (g: GroupDef) => {
    if (!plan) return;
    setBusy(g.id);
    try {
      // Re-validate right before deleting (ТЗ §20): what was shown must still be it.
      let fresh: DockerCleanupPlan;
      try {
        fresh = await dockerApi.cleanupPlan(sessionId, sudo);
      } catch (e) {
        toast.error(describeServerError(e));
        return;
      }
      const shown = g.items(plan);
      const now = g.items(fresh);
      setPlan(fresh);
      if (!sameItems(shown, now)) {
        toast.info(t('ui3.docker.cl.changed', { group: g.title }));
        return;
      }
      if (now && now.length === 0) {
        toast.info(t('docker.cl.nothing'));
        return;
      }
      const notes = [g.condition];
      if (now?.length) {
        notes.push(
          t('ui3.docker.cl.note.items', { n: now.length, names: nameList(now.map((i) => i.name)) }),
        );
      }
      if (g.warning) notes.push(g.warning);
      notes.push(t('ui3.docker.cl.estimateNote'));
      await runAction(
        (confirmed) => dockerApi.prune(sessionId, g.target, sudo, confirmed),
        t('docker.cl.done'),
        notes,
      );
      await analyze();
    } finally {
      setBusy(null);
    }
  };

  // First analysis: the same two rows of cards, their bodies as placeholders.
  if (!plan && loading) return <CleanupSkeleton />;
  if (!plan) {
    return (
      <PanelLayout>
        <Panel className="flex-1">
          {error ? (
            <ErrorState
              title={t('docker.cl.title')}
              message={describeServerError(error)}
              onRetry={() => void analyze()}
              retrying={loading}
              retryLabel={t('docker.cl.analyze')}
            />
          ) : (
            <EmptyState
              icon={<Brush />}
              title={t('docker.cl.title')}
              description={t('docker.cl.hint')}
              action={
                <Button
                  variant="primary"
                  icon={<Search size={16} />}
                  busy={loading}
                  onClick={() => void analyze()}
                >
                  {t('docker.cl.analyze')}
                </Button>
              }
            />
          )}
        </Panel>
      </PanelLayout>
    );
  }

  const major = majorVersion(dockerVersion);
  // Docker < 23: plain `volume prune` takes every unused volume, named too.
  const oldVolumePrune = major !== null && major < 23;
  const volumeItems = (p: DockerCleanupPlan) =>
    allVolumes || oldVolumePrune
      ? p.unusedVolumes
      : p.unusedVolumes.filter((v) => v.note === 'anonymous');

  const groups: GroupDef[] = [
    {
      id: 'dangling',
      title: t('docker.cl.danglingImages'),
      risk: 'low',
      condition: t('ui3.docker.cl.cond.dangling'),
      items: (p) => p.danglingImages,
      reclaim: () => ({ size: null, note: t('ui3.docker.cl.reclaim.imagesTogether') }),
      target: { type: 'images', all: false },
    },
    {
      id: 'cache',
      title: t('docker.cl.buildCache'),
      risk: 'low',
      condition: allCache ? t('ui3.docker.cl.cond.cacheAll') : t('ui3.docker.cl.cond.cache'),
      items: () => null,
      reclaim: (p) => ({ size: dfRow(p, 'Build Cache')?.reclaimable || null }),
      target: { type: 'buildCache', all: allCache },
      option: <Option checked={allCache} onChange={setAllCache} label={t('docker.cl.allCache')} />,
    },
    {
      id: 'networks',
      title: t('docker.cl.networks'),
      risk: 'low',
      condition: t('ui3.docker.cl.cond.networks'),
      items: (p) => p.unusedNetworks,
      reclaim: () => ({ size: null, note: t('ui3.docker.cl.reclaim.networks') }),
      target: { type: 'networks' },
    },
    {
      id: 'containers',
      title: t('docker.cl.containers'),
      risk: 'medium',
      condition: t('ui3.docker.cl.cond.containers'),
      items: (p) => p.stoppedContainers,
      reclaim: (p) => ({ size: dfRow(p, 'Containers')?.reclaimable || null }),
      target: { type: 'containers' },
    },
    {
      id: 'images',
      title: t('docker.cl.unusedImages'),
      risk: 'medium',
      condition: t('ui3.docker.cl.cond.images'),
      // `image prune --all` takes the untagged ones too.
      items: (p) => [...p.unusedImages, ...p.danglingImages],
      reclaim: (p) => ({ size: dfRow(p, 'Images')?.reclaimable || null }),
      target: { type: 'images', all: true },
    },
    {
      id: 'volumes',
      title: t('docker.cl.volumes'),
      risk: 'high',
      condition: oldVolumePrune
        ? t('ui3.docker.cl.cond.volumesOld', { version: dockerVersion ?? '' })
        : allVolumes
          ? t('ui3.docker.cl.cond.volumesAll')
          : t('ui3.docker.cl.cond.volumes'),
      items: volumeItems,
      reclaim: (p) => ({
        size: dfRow(p, 'Local Volumes')?.reclaimable || null,
        note: t('ui3.docker.cl.reclaim.volumes'),
      }),
      target: { type: 'volumes', all: allVolumes && !oldVolumePrune },
      warning: `${t('docker.cl.volumesWarning')} ${t('ui3.docker.v.detachedHint')}`,
      option: oldVolumePrune ? undefined : (
        <Option checked={allVolumes} onChange={setAllVolumes} label={t('docker.cl.allVolumes')} />
      ),
    },
  ];
  const block = (g: GroupDef) => (
    <Group
      key={g.id}
      def={g}
      items={g.items(plan)}
      reclaim={g.reclaim(plan)}
      busy={busy === g.id}
      disabled={!!busy || loading}
      onPrune={() => void prune(g)}
    />
  );

  // Each group is its own card (ADR-0035 §8); the safe ones apart from the
  // dangerous ones — two rows of three equal cards sharing the height; a long
  // list scrolls inside its card. «Обновить анализ» is secondary: the prunes
  // are the actions.
  return (
    <PanelLayout>
      <Toolbar label={t('docker.cl.title')} bordered={false} className="px-0">
        <p
          className="min-w-0 flex-1 truncate text-caption text-muted-foreground"
          title={t('docker.cl.hint')}
        >
          {t('ui3.docker.cl.estimateNote')}
        </p>
        {error ? (
          <span
            role="status"
            className="max-w-64 shrink truncate text-caption text-destructive"
            title={describeServerError(error)}
          >
            {describeServerError(error)}
          </span>
        ) : null}
        <Button
          className="shrink-0"
          icon={<RefreshCw size={16} className={loading ? 'animate-spin' : undefined} />}
          disabled={loading || !!busy}
          onClick={() => void analyze()}
        >
          {t('docker.cl.again')}
        </Button>
      </Toolbar>
      <GroupRow id="docker-cl-safe" title={t('ui3.docker.cl.safe')}>
        {groups.filter((g) => g.risk === 'low').map(block)}
      </GroupRow>
      <GroupRow
        id="docker-cl-danger"
        title={t('ui3.docker.cl.dangerous')}
        icon={<ShieldAlert aria-hidden className="size-(--icon) text-warning" />}
      >
        {groups.filter((g) => g.risk !== 'low').map(block)}
      </GroupRow>
    </PanelLayout>
  );
}

/** A titled row of three equal cards; the rows share the work area's height. */
function GroupRow({
  id,
  title,
  icon,
  children,
}: {
  id: string;
  title: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex min-h-0 flex-1 flex-col gap-2">
      <h3 id={id} className="flex shrink-0 items-center gap-2 text-label">
        {icon}
        {title}
      </h3>
      <PanelGrid cols={3}>{children}</PanelGrid>
    </section>
  );
}

/** The cleanup before the first analysis answers: the toolbar and the six cards. */
function CleanupSkeleton() {
  const card = (key: number) => (
    <Panel
      key={key}
      aria-hidden
      title={<Skeleton className="h-3 w-40" />}
      actions={<Skeleton className="h-(--h-control) w-24" />}
      padded
      bodyClassName="gap-2"
    >
      <Skeleton className="h-3 w-1/2" />
      <Skeleton className="h-3 w-5/6" />
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-3/4" />
    </Panel>
  );
  return (
    <PanelLayout role="status" aria-busy="true">
      <Toolbar label={t('docker.cl.title')} bordered={false} className="px-0">
        <p className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
          {t('ui4.docker.cl.analyzing')}
        </p>
        <Button
          className="shrink-0"
          icon={<RefreshCw size={16} className="animate-spin" />}
          disabled
        >
          {t('docker.cl.again')}
        </Button>
      </Toolbar>
      <GroupRow id="docker-cl-safe" title={t('ui3.docker.cl.safe')}>
        {[0, 1, 2].map(card)}
      </GroupRow>
      <GroupRow
        id="docker-cl-danger"
        title={t('ui3.docker.cl.dangerous')}
        icon={<ShieldAlert aria-hidden className="size-(--icon) text-warning" />}
      >
        {[3, 4, 5].map(card)}
      </GroupRow>
    </PanelLayout>
  );
}

function Option({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex items-center gap-2 text-caption">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      {label}
    </label>
  );
}

/** Items shown before the «show all» click. */
const PREVIEW = 5;

function Group({
  def,
  items,
  reclaim,
  busy,
  disabled,
  onPrune,
}: {
  def: GroupDef;
  /** Null: Docker does not list them (build cache), only the size. */
  items: DockerCleanupItem[] | null;
  reclaim: { size: string | null; note?: string };
  busy: boolean;
  disabled: boolean;
  onPrune: () => void;
}) {
  const [open, setOpen] = useState(false);
  const empty = items !== null && items.length === 0;
  const shown = items ? (open ? items : items.slice(0, PREVIEW)) : [];
  return (
    <Panel
      aria-label={def.title}
      data-risk={def.risk}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{def.title}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {items ? items.length : DASH}
          </span>
        </span>
      }
      actions={
        <>
          <Badge variant={RISK_BADGE[def.risk]} className="shrink-0">
            {t(RISK_LABEL[def.risk])}
          </Badge>
          {/* Removing is always the dangerous kind of action: danger tone, and the
              engine's confirmation names the server and the exact command. */}
          <Button
            className="shrink-0"
            variant="danger"
            busy={busy}
            disabled={disabled || empty}
            icon={<Brush size={16} />}
            onClick={onPrune}
          >
            {t('docker.cl.prune')}
          </Button>
        </>
      }
      padded
      scroll
      bodyClassName="gap-2"
    >
      <p className="text-caption text-muted-foreground tabular-nums">
        {t('ui3.docker.cl.estimate', { size: reclaim.size ?? DASH })}
        {reclaim.note && ` · ${reclaim.note}`}
      </p>
      <p className="text-caption text-muted-foreground">{def.condition}</p>
      {def.option}
      {def.warning && <p className="text-caption text-warning">{def.warning}</p>}
      {items === null ? (
        <p className="text-caption text-muted-foreground">{t('docker.cl.cacheNote')}</p>
      ) : empty ? (
        <p className="text-caption text-subtle-foreground">{t('docker.cl.nothing')}</p>
      ) : (
        <ul className="flex flex-col gap-0.5 text-body">
          {shown.map((i) => (
            <li key={i.id || i.name} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate" title={i.name}>
                {i.name}
              </span>
              {i.note && (
                <span className="max-w-[40%] truncate text-caption text-muted-foreground">
                  {i.note}
                </span>
              )}
              {i.size && (
                <span className="shrink-0 text-caption text-muted-foreground tabular-nums">
                  {i.size}
                </span>
              )}
            </li>
          ))}
          {items.length > PREVIEW && (
            <li>
              <button
                type="button"
                aria-expanded={open}
                className="flex items-center gap-1 rounded-sm text-caption text-primary hover:underline"
                onClick={() => setOpen((o) => !o)}
              >
                {open ? (
                  <ChevronDown aria-hidden className="size-(--icon-sm)" />
                ) : (
                  <ChevronRight aria-hidden className="size-(--icon-sm)" />
                )}
                {open ? t('docker.cl.less') : t('docker.cl.more', { n: items.length - PREVIEW })}
              </button>
            </li>
          )}
        </ul>
      )}
    </Panel>
  );
}
