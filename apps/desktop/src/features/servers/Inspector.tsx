import { useState, type ReactNode } from 'react';
import { Clock, FolderTree, MoreHorizontal, Pencil, Play, Server } from 'lucide-react';
import type { SshProfile } from '@jafari-terminal/shared-types';

import { belowElement, showContextMenu, type CtxItem } from '../../app/contextMenu';
import { Button } from '../../components/Button';
import { GroupIcon } from '../../components/GroupIcon';
import { cn } from '../../shared/lib/utils';
import { Button as KitButton } from '../../shared/ui/button';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { useGroups } from '../../stores/groups';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { connectServer, openServerSftp, serverMenu, serversMenu } from '../connections/commands';
import { editProfile } from '../connections/editors';
import { SESSION_STATUS, SESSION_TEXT } from '../connections/status';
import { CHIP_IDS, CHIP_NAMES, chipView, TONE_CLASS } from '../metrics/chips';
import { DASH, freshness, pendingUpdates, updatesText } from '../metrics/format';
import { useMetrics } from '../metrics/store';
import { useNow } from '../metrics/summary';
import { readWidth, Splitter, writeWidth } from '../sidebar/Splitter';
import { formatWhen, hostPort } from './scope';

const WIDTH_KEY = 'jafari-terminal.inspector.width';
export const INSPECTOR_MIN = 240;
export const INSPECTOR_MAX = 480;
const INSPECTOR_DEFAULT = 300;

const AUTH: Record<SshProfile['authMethod'], string> = {
  password: 'пароль',
  key: 'файл ключа',
  agent: 'ssh-agent',
  teamCertificate: 'сертификат команды',
};

/**
 * The servers view's right pane (GNOME «utility pane»): the focused server's
 * properties and its commands, or what a multiple selection can do. Resizable
 * from its left edge; the width is remembered.
 *
 * One type scale: labels and values are both `text-body` (labels muted), section
 * headings `text-caption`; monospace only for the address (host, port).
 */
export function Inspector({
  selected,
  focused,
}: {
  selected: readonly SshProfile[];
  focused: string | null;
}) {
  const [width, setWidth] = useState(() =>
    readWidth(WIDTH_KEY, INSPECTOR_DEFAULT, INSPECTOR_MIN, INSPECTOR_MAX),
  );
  const profiles = useProfiles((s) => s.profiles);
  const current =
    selected.length > 1 ? null : (profiles.find((p) => p.id === focused) ?? selected[0] ?? null);

  return (
    <aside
      aria-label="Инспектор"
      className="relative flex shrink-0 flex-col rounded-xl bg-card ring-1 ring-border"
      style={{ width }}
    >
      <Splitter
        label="Ширина инспектора"
        value={width}
        min={INSPECTOR_MIN}
        max={INSPECTOR_MAX}
        fallback={INSPECTOR_DEFAULT}
        grow={-1}
        onChange={setWidth}
        onCommit={(w) => writeWidth(WIDTH_KEY, w)}
        className="-left-(--panel-gap)"
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-(--panel-inset)">
        {/* Shown only while something is selected (the view decides), so there
            is always a server or a selection here — no «Выберите …» placeholder. */}
        {selected.length > 1 ? <Many list={selected} /> : current && <Properties p={current} />}
      </div>
    </aside>
  );
}

function Many({ list }: { list: readonly SshProfile[] }) {
  return (
    <div className="flex flex-col gap-4">
      <h2 className="flex h-(--h-control) items-center text-heading">
        Выбрано серверов: {list.length}
      </h2>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon={<Play className="size-(--icon)" />}
          className="grow"
          onClick={() => {
            void (async () => {
              for (const p of list) await connectServer(p.id);
            })();
          }}
        >
          Подключить все
        </Button>
        <MoreButton
          menu={() => {
            const ids = new Set(list.map((p) => p.id));
            return serversMenu(useProfiles.getState().profiles.filter((p) => ids.has(p.id)));
          }}
        />
      </div>
      <ul className="flex flex-col gap-1 text-body text-muted-foreground">
        {list.map((p) => (
          <li key={p.id} className="truncate">
            {p.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The rest of the selection's context menu (duplicate, favourite, group,
 * delete) under a «⋯» button. No `title`: a native tooltip over a menu button
 * hangs WebView2 (ADR-0020 §6).
 */
function MoreButton({ menu }: { menu: () => CtxItem[] }) {
  return (
    <KitButton
      type="button"
      variant="outline"
      icon
      aria-label="Другие действия"
      aria-haspopup="menu"
      onClick={(e) => {
        const button = e.currentTarget;
        void showContextMenu(menu(), belowElement(button), button);
      }}
    >
      <MoreHorizontal className="size-(--icon)" aria-hidden />
    </KitButton>
  );
}

/** A titled block of label/value rows. */
function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex h-(--h-xs) items-center justify-between gap-2">
        <h3 className="text-caption font-semibold text-muted-foreground">{title}</h3>
        {aside}
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 text-body">
        {children}
      </dl>
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </>
  );
}

/** Host, IP, port: the only monospace text, selectable for copying. */
function Mono({ children }: { children: ReactNode }) {
  return (
    <span className="font-mono break-all" data-selectable>
      {children}
    </span>
  );
}

function Properties({ p }: { p: SshProfile }) {
  const groups = useGroups((s) => s.groups);
  const profiles = useProfiles((s) => s.profiles);
  const sessions = useSessions((s) => s.sessions);
  const group = groups.find((g) => g.id === p.groupId);
  const jump = p.jumpProfileId ? profiles.find((x) => x.id === p.jumpProfileId) : undefined;
  const open = Object.values(sessions).filter(
    (s) => s.kind.type === 'ssh' && s.kind.profileId === p.id,
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className="flex size-(--h-control) shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
        >
          <Server className="size-(--icon)" />
        </span>
        <div className="min-w-0">
          <h2 className="truncate text-heading" title={p.name}>
            {p.name}
          </h2>
          <p className="truncate text-body text-muted-foreground" data-selectable>
            {p.username}@<span className="font-mono">{hostPort(p)}</span>
          </p>
        </div>
      </div>
      {/* The bar's controls are one height (--h-control); a narrow pane wraps them
          into rows that each fill the width (grow), never a ragged edge. */}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon={<Play className="size-(--icon)" />}
          className="grow"
          onClick={() => void connectServer(p.id)}
        >
          Подключить
        </Button>
        <Button
          icon={<FolderTree className="size-(--icon)" />}
          className="grow"
          onClick={() => void openServerSftp(p.id)}
        >
          Открыть SFTP
        </Button>
        <Button
          icon={<Pencil className="size-(--icon)" />}
          className="grow"
          onClick={() => editProfile(p)}
        >
          Изменить…
        </Button>
        <MoreButton
          menu={() => serverMenu(useProfiles.getState().profiles.find((x) => x.id === p.id) ?? p)}
        />
      </div>
      <HostMetricsSection profileId={p.id} />
      <Section title="Подключение">
        <Row label="Группа">
          {group ? (
            <span className="inline-flex max-w-full items-center gap-2">
              <GroupIcon icon={group.icon} color={group.color} />
              <span className="truncate">{group.name}</span>
            </span>
          ) : (
            'без группы'
          )}
        </Row>
        <Row label="Хост">
          <Mono>{p.host}</Mono>
        </Row>
        <Row label="Порт">
          <Mono>{p.port}</Mono>
        </Row>
        <Row label="Пользователь">{p.username}</Row>
        <Row label="Вход">
          {AUTH[p.authMethod]}
          {p.authMethod === 'password' && (p.passwordSaved ? ' · сохранён' : ' · спросит')}
        </Row>
        {p.authMethod === 'key' && (
          <Row label="Ключ">
            <span className="break-all" data-selectable>
              {p.keyPath || DASH}
            </span>
          </Row>
        )}
        <Row label="Jump host">{jump ? jump.name : 'напрямую'}</Row>
      </Section>
      <Section title="Параметры">
        <Row label="Keep-alive">
          {p.keepaliveSecs > 0
            ? `каждые ${p.keepaliveSecs} с, до ${p.keepaliveMax} пропусков`
            : 'выключен'}
        </Row>
        <Row label="Таймаут">{p.connectTimeoutSecs} с</Row>
        <Row label="Обрыв">{p.autoReconnect ? 'переподключаться' : 'не переподключаться'}</Row>
        <Row label="Терминал">{p.termType}</Row>
      </Section>
      <Section title="Активность">
        <Row label="Сессии">
          {open.length === 0 ? (
            'нет открытых'
          ) : (
            <ul className="flex flex-col gap-1">
              {open.map((s) => (
                <li key={s.id} className="flex min-w-0 items-center">
                  <StatusIndicator status={SESSION_STATUS[s.state]} label={SESSION_TEXT[s.state]} />
                </li>
              ))}
            </ul>
          )}
        </Row>
        <Row label="Подключался">{formatWhen(p.lastConnectedAt)}</Row>
        <Row label="Создан">{formatWhen(p.createdAt)}</Row>
        <Row label="Изменён">{formatWhen(p.updatedAt)}</Row>
      </Section>
      {p.notes.trim() && (
        <section aria-label="Заметки" className="flex flex-col gap-2">
          <h3 className="flex h-(--h-xs) items-center text-caption font-semibold text-muted-foreground">
            Заметки
          </h3>
          <p className="text-body whitespace-pre-wrap" data-selectable>
            {p.notes}
          </p>
        </section>
      )}
    </div>
  );
}

/**
 * The server's last known metrics — the very numbers, rounding and colours
 * of the status bar chips (`chipView`) — with their age. The servers view
 * does not probe: a connected server's numbers are as of the last probe of
 * its terminal tab, and they say so.
 */
function HostMetricsSection({ profileId }: { profileId: string }) {
  const known = useMetrics((s) => s.byProfile[profileId]);
  const now = useNow();
  const sample = known?.sample ?? null;
  const info = known?.info ?? null;
  const fresh = freshness(known?.at, now);
  const updates = pendingUpdates(info?.updates);

  if (!fresh) {
    return (
      <Section title="Показатели">
        <Row label="Данные">нет — подключитесь к серверу</Row>
      </Section>
    );
  }
  return (
    <Section
      title="Показатели"
      aside={
        <span
          className="flex min-w-0 items-center gap-1 text-caption text-muted-foreground"
          title={new Date(known!.at).toLocaleString('ru-RU')}
        >
          {fresh.stale && <Clock aria-hidden className="size-(--icon) shrink-0" />}
          <span className="truncate">{fresh.text}</span>
        </span>
      }
    >
      {CHIP_IDS.map((id) => {
        const v = chipView(id, sample, info);
        return (
          <Row key={id} label={CHIP_NAMES[id]}>
            <span className={cn('font-medium tabular-nums', TONE_CLASS[v.tone])}>{v.value}</span>
            {v.detail && <span className="text-muted-foreground"> · {v.detail}</span>}
          </Row>
        );
      })}
      {info?.os && <Row label="ОС">{info.os}</Row>}
      {info?.kernel && <Row label="Ядро">{info.kernel}</Row>}
      {updates && (
        <Row label="Обновления">
          <span className={cn(updates.security > 0 && TONE_CLASS.crit)}>
            {updatesText(updates)}
          </span>
        </Row>
      )}
    </Section>
  );
}
