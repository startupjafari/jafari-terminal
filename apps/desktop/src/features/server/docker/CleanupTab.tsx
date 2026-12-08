import { useState, type ReactNode } from 'react';
import { Brush, ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';
import type {
  DockerCleanupItem,
  DockerCleanupPlan,
  DockerDfRow,
  DockerPruneTarget,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { t, type MessageKey } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { DASH } from '../../metrics/format';
import { dockerApi } from './api';
import { describeServerError, runAction } from './shared';

/** `docker system df` row for a group («Images», «Local Volumes», …). */
function dfRow(plan: DockerCleanupPlan, kind: string): DockerDfRow | undefined {
  return plan.disk.find((r) => r.kind.toLowerCase() === kind.toLowerCase());
}

/**
 * Docker Cleanup (ТЗ §7): an analysis first — what each prune would remove,
 * listed, and how much Docker itself says can be reclaimed — then one
 * prune per group, each confirmed with the exact command (ТЗ §26).
 */
export function CleanupTab({ sessionId, sudo }: { sessionId: string; sudo: SudoChoice }) {
  const [plan, setPlan] = useState<DockerCleanupPlan | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [allImages, setAllImages] = useState(false);
  const [allCache, setAllCache] = useState(false);
  const [allVolumes, setAllVolumes] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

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

  const prune = async (id: string, target: DockerPruneTarget, done: MessageKey) => {
    setBusy(id);
    try {
      await runAction((confirmed) => dockerApi.prune(sessionId, target, sudo, confirmed), t(done));
      await analyze();
    } finally {
      setBusy(null);
    }
  };

  if (!plan) {
    return (
      <EmptyState
        className="m-4"
        icon={<Brush size={24} />}
        title={t('docker.cl.title')}
        description={error ? describeServerError(error) : t('docker.cl.hint')}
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
    );
  }

  const images = allImages ? plan.unusedImages : plan.danglingImages;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <p className="min-w-0 flex-1 text-caption text-muted-foreground">{t('docker.cl.hint')}</p>
        {error ? (
          <span className="text-caption text-destructive">{describeServerError(error)}</span>
        ) : null}
        <Button
          size="sm"
          icon={<RefreshCw size={16} className={loading ? 'animate-spin' : undefined} />}
          onClick={() => void analyze()}
        >
          {t('docker.cl.again')}
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-3 p-3 xl:grid-cols-2">
        <Group
          title={t('docker.cl.containers')}
          items={plan.stoppedContainers}
          reclaim={dfRow(plan, 'Containers')}
          busy={busy === 'containers'}
          disabled={!!busy}
          onPrune={() => void prune('containers', { type: 'containers' }, 'docker.cl.done')}
        />
        <Group
          title={allImages ? t('docker.cl.unusedImages') : t('docker.cl.danglingImages')}
          items={images}
          reclaim={dfRow(plan, 'Images')}
          busy={busy === 'images'}
          disabled={!!busy}
          option={
            <Option checked={allImages} onChange={setAllImages} label={t('docker.cl.allImages')} />
          }
          onPrune={() => void prune('images', { type: 'images', all: allImages }, 'docker.cl.done')}
        />
        <Group
          title={t('docker.cl.buildCache')}
          items={null}
          reclaim={dfRow(plan, 'Build Cache')}
          busy={busy === 'cache'}
          disabled={!!busy}
          option={
            <Option checked={allCache} onChange={setAllCache} label={t('docker.cl.allCache')} />
          }
          onPrune={() =>
            void prune('cache', { type: 'buildCache', all: allCache }, 'docker.cl.done')
          }
        />
        <Group
          title={t('docker.cl.networks')}
          items={plan.unusedNetworks}
          reclaim={undefined}
          busy={busy === 'networks'}
          disabled={!!busy}
          onPrune={() => void prune('networks', { type: 'networks' }, 'docker.cl.done')}
        />
        <Group
          title={t('docker.cl.volumes')}
          items={plan.unusedVolumes}
          reclaim={dfRow(plan, 'Local Volumes')}
          busy={busy === 'volumes'}
          disabled={!!busy}
          warning={t('docker.cl.volumesWarning')}
          option={
            <Option
              checked={allVolumes}
              onChange={setAllVolumes}
              label={t('docker.cl.allVolumes')}
            />
          }
          onPrune={() =>
            void prune('volumes', { type: 'volumes', all: allVolumes }, 'docker.cl.done')
          }
        />
      </div>
    </div>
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
const PREVIEW = 8;

function Group({
  title,
  items,
  reclaim,
  busy,
  disabled,
  option,
  warning,
  onPrune,
}: {
  title: string;
  /** Null: Docker does not list them (build cache), only the size. */
  items: DockerCleanupItem[] | null;
  reclaim: DockerDfRow | undefined;
  busy: boolean;
  disabled: boolean;
  option?: ReactNode;
  warning?: string;
  onPrune: () => void;
}) {
  const [open, setOpen] = useState(false);
  const empty = items !== null && items.length === 0;
  const shown = items ? (open ? items : items.slice(0, PREVIEW)) : [];
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h4 className="text-label">
            {title}
            {items && <span className="ml-2 text-muted-foreground">{items.length}</span>}
          </h4>
          <p className="text-caption text-muted-foreground">
            {t('docker.cl.reclaim', { size: reclaim?.reclaimable || DASH })}
          </p>
        </div>
        <Button
          size="sm"
          variant="danger"
          busy={busy}
          disabled={disabled || empty}
          icon={<Brush size={16} />}
          onClick={onPrune}
        >
          {t('docker.cl.prune')}
        </Button>
      </div>
      {option}
      {warning && (
        <p className="text-caption text-warning-foreground dark:text-warning">{warning}</p>
      )}
      {items === null ? (
        <p className="text-caption text-muted-foreground">{t('docker.cl.cacheNote')}</p>
      ) : empty ? (
        <p className="text-caption text-muted-foreground">{t('docker.cl.nothing')}</p>
      ) : (
        <ul className="flex flex-col gap-0.5 text-sm">
          {shown.map((i) => (
            <li key={i.id || i.name} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate" title={i.name}>
                {i.name}
              </span>
              {i.note && (
                <span className="truncate text-caption text-muted-foreground">{i.note}</span>
              )}
              {i.size && <span className="shrink-0 text-caption tabular-nums">{i.size}</span>}
            </li>
          ))}
          {items.length > PREVIEW && (
            <li>
              <button
                type="button"
                className="flex items-center gap-1 text-caption text-primary hover:underline"
                onClick={() => setOpen((o) => !o)}
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                {open ? t('docker.cl.less') : t('docker.cl.more', { n: items.length - PREVIEW })}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
