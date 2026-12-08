import type { SyntheticEvent } from 'react';
import { ArrowRight, Clock } from 'lucide-react';
import type { ConnectionGroup, SshProfile } from '@jafari-terminal/shared-types';

import { contextMenuHandlers } from '../../app/contextMenu';
import { GroupIcon } from '../../components/GroupIcon';
import { cn } from '../../shared/lib/utils';
import { Button } from '../../shared/ui/button';
import { Card } from '../../shared/ui/card';
import { useGroups } from '../../stores/groups';
import { ALL_SERVERS, useUi } from '../../stores/ui';
import { connectServer, openServerSftp, serverMenu } from '../connections/commands';
import { chipView, TONE_BG, TONE_CLASS, type ChipId, type ChipView } from '../metrics/chips';
import { freshness } from '../metrics/format';
import { useMetrics, type KnownHost } from '../metrics/store';
import { useOnlineProfiles } from '../metrics/summary';
import { hostPort } from '../servers/scope';

/** The meters of a card: what the status bar shows first, and the disk «Требуют внимания» watches. */
const CARD_METERS: readonly ChipId[] = ['cpu', 'ram', 'disk'];

/** «Недавние»: equal cards of the last used servers, double click connects. */
export function RecentServers({ servers, now }: { servers: SshProfile[]; now: number }) {
  const groups = useGroups((s) => s.groups);
  const known = useMetrics((s) => s.byProfile);
  const online = useOnlineProfiles();
  const byId = new Map(groups.map((g) => [g.id, g]));

  return (
    <section aria-labelledby="home-recent" className="col-span-12 flex flex-col gap-2">
      <div className="flex min-h-(--h-md) items-center justify-between gap-2">
        <h2 id="home-recent" className="text-heading">
          Недавние
        </h2>
        {/* Secondary (outline, text): each card below is a panel of its own. */}
        <Button
          size="sm"
          variant="outline"
          onClick={() => useUi.getState().openServers(ALL_SERVERS)}
        >
          Все серверы
          <ArrowRight size={16} aria-hidden />
        </Button>
      </div>
      {/* Rows of equal height (`auto-rows-fr`): every card is the same size. */}
      <div className="grid auto-rows-fr grid-cols-1 gap-(--panel-gap) @min-[560px]:grid-cols-2 @min-[880px]:grid-cols-3">
        {servers.map((p) => (
          <ServerCard
            key={p.id}
            profile={p}
            group={p.groupId ? (byId.get(p.groupId) ?? null) : null}
            known={known[p.id]}
            online={online.has(p.id)}
            now={now}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * The live session's probe writes the server's last known snapshot as well
 * (`useMetrics.byProfile`, CPU carried over the first probe), so that one
 * snapshot is the newest data either way; `online` says whether it is live.
 * Домой does not probe: values older than `STALE_MS` are dimmed and say how
 * old they are.
 */
function ServerCard({
  profile: p,
  group,
  known,
  online,
  now,
}: {
  profile: SshProfile;
  group: ConnectionGroup | null;
  known: KnownHost | undefined;
  online: boolean;
  now: number;
}) {
  const sample = known?.sample ?? null;
  const info = known?.info ?? null;
  const fresh = freshness(known?.at, now);
  const caption = fresh
    ? fresh.text
    : online
      ? 'Нет данных — откройте вкладку сервера'
      : 'Нет данных — подключитесь';
  const stale = !fresh || fresh.stale;
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  const address = hostPort(p);

  return (
    <Card
      role="group"
      aria-label={p.name}
      size="sm"
      className="gap-3 px-3"
      onDoubleClick={() => void connectServer(p.id)}
      {...contextMenuHandlers(() => serverMenu(p))}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex h-6 items-center gap-2">
          <span
            role="img"
            aria-label={online ? 'подключён' : 'не подключён'}
            title={online ? 'Подключён' : 'Не подключён'}
            className={cn(
              'size-2 shrink-0 rounded-full',
              online ? 'bg-success' : 'bg-muted-foreground/50',
            )}
          />
          <span className="min-w-0 flex-1 truncate font-medium" title={p.name}>
            {p.name}
          </span>
        </div>
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span className="flex h-4 min-w-0 items-center gap-2">
            {group ? (
              <GroupIcon icon={group.icon} color={group.color} size={16} />
            ) : (
              <span aria-hidden className="size-4 shrink-0" />
            )}
            <span className="truncate">{group?.name ?? 'Без группы'}</span>
          </span>
          <span className="truncate font-mono" title={`${p.username}@${address}`}>
            {address}
          </span>
          <span className="truncate" title={info?.kernel ?? undefined}>
            {info?.os ?? 'ОС неизвестна'}
          </span>
        </div>
        <div className={cn('flex flex-col gap-1', stale && sample && 'opacity-60')}>
          {CARD_METERS.map((id) => (
            <Meter key={id} view={chipView(id, sample, info)} value={meterValue(id, sample)} />
          ))}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1 text-xs text-muted-foreground">
          {fresh?.stale && <Clock size={16} aria-hidden className="shrink-0" />}
          <span
            className="truncate"
            title={known ? new Date(known.at).toLocaleString('ru-RU') : undefined}
          >
            {caption}
          </span>
        </span>
        <Button
          size="md"
          variant="outline"
          onClick={() => void connectServer(p.id)}
          onDoubleClick={stop}
        >
          SSH
        </Button>
        <Button
          size="md"
          variant="outline"
          onClick={() => void openServerSftp(p.id)}
          onDoubleClick={stop}
        >
          SFTP
        </Button>
      </div>
    </Card>
  );
}

/** The raw percentage behind a meter (its fill); null — unknown. */
function meterValue(id: ChipId, s: KnownHost['sample']): number | null {
  if (!s) return null;
  if (id === 'cpu') return s.cpu;
  if (id === 'ram') return s.mem;
  if (id === 'disk') return s.disk;
  return null;
}

/** A mini bar: the chip's label, its level-coloured fill, the chip's value right-aligned. */
function Meter({ view, value }: { view: ChipView; value: number | null }) {
  const known = value !== null && Number.isFinite(value);
  const width = known ? Math.min(100, Math.max(0, value)) : 0;
  return (
    <div className="flex h-4 items-center gap-2 text-xs" title={view.tip}>
      <span className="w-8 shrink-0 text-muted-foreground">{view.label}</span>
      <span
        role="meter"
        aria-label={view.label ?? view.id}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.round(width) : undefined}
        aria-valuetext={known ? view.value : 'нет данных'}
        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
      >
        <span
          className={cn('block h-full rounded-full', TONE_BG[view.tone])}
          style={{ width: `${width}%` }}
        />
      </span>
      <span className={cn('w-10 shrink-0 text-right tabular-nums', known && TONE_CLASS[view.tone])}>
        {view.value}
      </span>
    </div>
  );
}
