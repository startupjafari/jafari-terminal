import { useEffect, useMemo, useState } from 'react';
import { History, RotateCw, Trash2 } from 'lucide-react';
import type { HistoryEntry } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { describeError } from '../../ipc/errors';
import { useHistory } from './history';
import { useProfiles } from '../../stores/profiles';
import { toast } from '../../stores/toasts';
import { connectProfile } from '../palette/CommandPalette';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';

const fail = (e: unknown) => toast.error(describeError(e));

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин ${s % 60} с`;
  const h = Math.floor(m / 60);
  return `${h} ч ${m % 60} мин`;
}

const STATUS: Record<HistoryEntry['status'], { label: string; status: Status }> = {
  connected: { label: 'подключено', status: 'ok' },
  disconnected: { label: 'завершено', status: 'stopped' },
  failed: { label: 'ошибка', status: 'error' },
};

const historyId = (h: HistoryEntry) => h.id;
const NO_ROWS: HistoryEntry[] = [];
const BY_START = { column: 'started', direction: 'desc' } as const;
const address = (h: HistoryEntry) => `${h.username}@${h.host}:${h.port}`;
const duration = (h: HistoryEntry, now: number) =>
  h.status === 'failed' ? null : (h.endedAt ?? now) - h.startedAt;

/** Each saved profile among `rows` once (a profile may appear in many entries). */
function connectable(rows: HistoryEntry[], known: ReadonlySet<string>): string[] {
  return [
    ...new Set(rows.flatMap((h) => (h.profileId && known.has(h.profileId) ? [h.profileId] : []))),
  ];
}

function historyColumns(now: number, known: ReadonlySet<string>): DataTableColumn<HistoryEntry>[] {
  return [
    {
      id: 'profile',
      header: 'Профиль',
      width: 150,
      minWidth: 80,
      grow: true,
      maxWidth: 320,
      pinned: true,
      className: 'font-medium',
      sortValue: (h) => h.profileName,
      cell: (h) => h.profileName,
    },
    {
      id: 'address',
      header: 'Адрес',
      width: 200,
      grow: 0.5,
      maxWidth: 360,
      selectable: true,
      className: 'font-mono text-mono text-muted-foreground',
      sortValue: address,
      cellTitle: address,
      cell: address,
    },
    {
      id: 'started',
      header: 'Начало',
      width: 150,
      descFirst: true,
      className: 'text-muted-foreground tabular-nums',
      sortValue: (h) => h.startedAt,
      cell: (h) => new Date(h.startedAt).toLocaleString('ru-RU'),
    },
    {
      id: 'duration',
      header: 'Длительность',
      width: 110,
      align: 'end',
      descFirst: true,
      className: 'text-muted-foreground tabular-nums',
      sortValue: (h) => duration(h, now),
      cell: (h) => {
        const ms = duration(h, now);
        return ms === null ? '—' : formatDuration(ms);
      },
    },
    {
      id: 'status',
      header: 'Итог',
      width: 240,
      grow: 0.5,
      maxWidth: 480,
      sortValue: (h) => STATUS[h.status].label,
      cellTitle: (h) => h.errorCode ?? undefined,
      cell: (h) => (
        <span className="flex min-w-0 items-center gap-2">
          <StatusIndicator
            status={STATUS[h.status].status}
            label={STATUS[h.status].label}
            tone={h.status === 'failed'}
            className="shrink-0"
          />
          {h.errorCode && (
            <span className="truncate text-muted-foreground">
              {describeError({ code: h.errorCode, message: h.errorCode })}
            </span>
          )}
        </span>
      ),
    },
    {
      id: 'actions',
      header: '',
      width: 120,
      align: 'end',
      resizable: false,
      cell: (h) => {
        const exists = !!h.profileId && known.has(h.profileId);
        return (
          <Button
            // Row-sized by the table (UI v4). Enter and double-click do the same; the grid stays one Tab stop.
            tabIndex={-1}
            disabled={!exists}
            title={exists ? undefined : 'Профиль удалён'}
            onClick={() => connectProfile(h.profileId!)}
          >
            Подключиться
          </Button>
        );
      },
    },
  ];
}

/** Clears the history after a confirmation. */
export async function clearHistory() {
  const ok = await confirmDestructive({
    title: 'Очистить историю подключений?',
    message: 'Все записи истории будут удалены.',
    action: 'Очистить',
  }).catch((e: unknown) => {
    fail(e);
    return false;
  });
  if (ok) await useHistory.getState().clear().catch(fail);
}

/** Recent SSH connections (no passwords are ever stored): the History view. */
export function HistoryPanel() {
  const rows = useHistory((s) => s.rows);
  // "Now" for rows still connected; refreshed with the list.
  const now = useHistory((s) => s.loadedAt);
  const profiles = useProfiles((s) => s.profiles);
  // A refresh keeps the rows on screen; only the button spins (UI v4).
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    return useHistory
      .getState()
      .load()
      .catch(fail)
      .finally(() => setRefreshing(false));
  };
  useEffect(() => {
    void useHistory.getState().load().catch(fail);
  }, []);

  const known = useMemo(() => new Set(profiles.map((p) => p.id)), [profiles]);
  const columns = useMemo(() => historyColumns(now, known), [now, known]);
  const connect = (picked: HistoryEntry[]) => connectable(picked, known).forEach(connectProfile);

  return (
    <>
      <PageHeader
        title="История подключений"
        subtitle="Когда, куда, сколько длилось и чем закончилось. Пароли не хранятся."
        actions={
          <>
            <Button
              icon={<RotateCw className="size-(--icon)" />}
              busy={refreshing}
              onClick={() => void refresh()}
            >
              Обновить
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 className="size-(--icon)" />}
              disabled={!rows?.length}
              onClick={() => void clearHistory()}
            >
              Очистить
            </Button>
          </>
        }
      />
      <PanelLayout>
        <Panel aria-label="История подключений" className="min-h-0 flex-1">
          {/* First load: the table's own skeleton (its columns), then rows or empty. */}
          <DataTable
            className="min-h-0 flex-1"
            label="История подключений"
            tableId="history"
            rows={rows ?? NO_ROWS}
            loading={rows === null}
            empty={
              <EmptyState
                icon={<History />}
                title="История пуста"
                description="Здесь появятся подключения: к чему, когда и чем закончилось."
              />
            }
            columns={columns}
            getRowId={historyId}
            defaultSort={BY_START}
            typeahead={(h) => h.profileName}
            onActivate={connect}
            // The core keeps no per-entry delete, so the menu only reconnects.
            contextMenu={(picked) => {
              const ids = connectable(picked, known);
              return [
                ids.length > 0 && {
                  label: ids.length > 1 ? `Подключиться (${ids.length})` : 'Подключиться',
                  action: () => ids.forEach(connectProfile),
                },
              ];
            }}
          />
        </Panel>
      </PanelLayout>
    </>
  );
}
