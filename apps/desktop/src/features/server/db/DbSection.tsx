import { useCallback, useEffect, useState } from 'react';
import { Database, Pencil, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import type { DbConnection, DbConnections } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { confirmDestructive } from '../../../app/confirm';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { SplitPane } from '../../../shared/ui/split-pane';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { ListRow } from '../../../shared/ui/list-row';
import { ListSkeleton, TableSkeleton } from '../../../shared/ui/skeletons';
import { cn } from '../../../shared/lib/utils';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import type { SectionViewProps } from '../sections';
import { dbApi } from './api';
import { ConnectionForm, engineLabel } from './ConnectionForm';
import { ActivityView, DiagnosticsView } from './DbStatus';
import { MongoView, QueryView, RedisKeysView, StructureView } from './DbViews';
import { describeDbError } from './errors';
// ── s7a: links ──
import { useIntent, usePending } from '../links/links';
import type { DbConnectionDraft } from '../navigate';
// ── end s7a ──

type Tab = 'structure' | 'query' | 'keys' | 'collections' | 'activity' | 'diagnostics';

/** The connection open per SSH session survives switching sections. */
const chosen = new Map<string, string>();

/**
 * Database Manager (ТЗ §21): saved connections of this server (PostgreSQL,
 * MySQL, MariaDB, Redis, MongoDB, SQLite) reached through the server's own
 * client over SSH; structure, data, SQL editor with history and export,
 * active connections and performance diagnostics. Writes are confirmed and
 * audited; a read-only connection refuses them.
 */
export default function DbSection({ sessionId, tabId, compact }: SectionViewProps) {
  const [list, setList] = useState<DbConnections | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(chosen.get(sessionId) ?? null);
  const [form, setForm] = useState<{
    existing: DbConnection | null;
    // ── s7a: links ──
    draft?: DbConnectionDraft;
    // ── end s7a ──
  } | null>(null);
  const caps = useCapabilities((s) => s.bySession[sessionId]);
  const tools = caps && 'caps' in caps && caps.caps ? caps.caps.tools : [];

  const load = useCallback(
    () =>
      dbApi.connections(sessionId).then(
        (l) => {
          setList(l);
          setError(null);
          setSelected((cur) =>
            cur && l.connections.some((c) => c.id === cur) ? cur : (l.connections[0]?.id ?? null),
          );
        },
        (e: unknown) => setError(describeDbError(e)),
      ),
    [sessionId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const pick = (id: string) => {
    chosen.set(sessionId, id);
    setSelected(id);
  };

  // ── s7a: links ── a saved connection, or a new one prefilled (a DB container)
  const pickLinked = usePending<DbConnection, string>(
    list?.connections,
    (c, id) => c.id === id || c.name === id,
    (c) => pick(c.id),
    (id) => t('links.notFound.connection', { name: id }),
  );
  useIntent(tabId, 'db', (i) => {
    if (i.draft) setForm({ existing: null, draft: i.draft });
    else if (i.connection) pickLinked(i.connection);
  });
  // ── end s7a ──

  const remove = async (c: DbConnection) => {
    const ok = await confirmDestructive({
      title: t('db.deleteTitle', { name: c.name }),
      message: t('db.deleteMessage'),
      action: t('db.delete'),
    });
    if (!ok) return;
    try {
      await dbApi.remove(sessionId, c.id);
      await load();
    } catch (e) {
      toast.error(describeDbError(e));
    }
  };

  const conn = list?.connections.find((c) => c.id === selected) ?? null;

  const aside = (
    <Panel
      aria-label={t('db.connections')}
      className={compact ? 'max-h-48 shrink-0' : 'min-h-0 flex-1'}
      title={t('db.connections')}
      actions={
        <IconButton
          label={t('db.newConnection')}
          icon={<Plus className="size-(--icon)" />}
          onClick={() => setForm({ existing: null })}
        />
      }
    >
      {error && (
        <ErrorState
          variant="inline"
          title={t('ui3.modules.db.listFailed')}
          message={<span className="whitespace-pre-wrap">{error}</span>}
          onRetry={() => void load()}
          className="m-2"
        />
      )}
      {!list && !error && <ListSkeleton rows={6} />}
      <ul className="min-h-0 flex-1 overflow-auto">
        {list?.connections.map((c) => (
          <li key={c.id}>
            <ListRow
              selected={c.id === selected}
              className="group"
              trailing={
                <>
                  <IconButton
                    label={t('db.editConnection')}
                    icon={<Pencil className="size-(--icon)" />}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => setForm({ existing: c })}
                  />
                  <IconButton
                    label={t('db.delete')}
                    icon={<Trash2 className="size-(--icon)" />}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => void remove(c)}
                  />
                </>
              }
            >
              <button
                type="button"
                className="flex h-full min-w-0 flex-1 items-center gap-2 text-left outline-none"
                aria-current={c.id === selected}
                title={`${c.name} · ${engineLabel(c.engine)}`}
                onClick={() => pick(c.id)}
              >
                <span className="min-w-0 truncate font-medium">{c.name}</span>
                <span className="shrink-0 text-caption text-muted-foreground">
                  {engineLabel(c.engine)}
                  {c.readOnly && ` · ${t('db.ro')}`}
                </span>
              </button>
            </ListRow>
          </li>
        ))}
      </ul>
    </Panel>
  );
  const main = (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-(--panel-gap)">
      {conn ? (
        <ConnectionView key={conn.id} sessionId={sessionId} conn={conn} />
      ) : !list && error ? (
        <Panel className="flex-1">
          <EmptyState icon={<Database />} title={t('ui3.modules.db.listFailed')} />
        </Panel>
      ) : !list ? (
        // First load: the connection card's shape (header + tabs + table).
        <Panel className="flex-1" aria-busy="true">
          <TableSkeleton columns={5} />
        </Panel>
      ) : (
        <Panel className="flex-1">
          <EmptyState
            icon={<Database />}
            title={t('db.noConnections')}
            description={t('db.noConnectionsHint')}
            action={
              <Button
                variant="primary"
                icon={<Plus className="size-(--icon)" />}
                onClick={() => setForm({ existing: null })}
              >
                {t('db.newConnection')}
              </Button>
            }
          />
        </Panel>
      )}
    </main>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PanelLayout>
        {compact ? (
          <>
            {aside}
            {main}
          </>
        ) : (
          <SplitPane
            gap
            direction="horizontal"
            id="db.connections"
            defaultSize={240}
            minSize={180}
            maxSize={420}
            minOtherSize={360}
            label={t('ui3.modules.db.resizeList')}
            className="min-h-0 flex-1"
            firstClassName="flex flex-col"
            secondClassName="flex flex-col"
          >
            {aside}
            {main}
          </SplitPane>
        )}
      </PanelLayout>
      {form && (
        <ConnectionForm
          sessionId={sessionId}
          existing={form.existing}
          draft={form.draft}
          readOnlyDefault={list?.readOnlyDefault ?? false}
          tools={tools}
          onClose={() => setForm(null)}
          onSaved={(c) => {
            setForm(null);
            pick(c.id);
            void load();
          }}
        />
      )}
    </div>
  );
}

function ConnectionView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const redis = conn.engine === 'redis';
  const mongo = conn.engine === 'mongo';
  const tabs: { value: Tab; label: string }[] = redis
    ? [
        { value: 'keys', label: t('db.tab.keys') },
        { value: 'query', label: t('db.tab.commands') },
        { value: 'activity', label: t('db.tab.clients') },
        { value: 'diagnostics', label: t('db.tab.diagnostics') },
      ]
    : mongo
      ? [
          { value: 'collections', label: t('db.tab.collections') },
          { value: 'activity', label: t('db.tab.activity') },
          { value: 'diagnostics', label: t('db.tab.diagnostics') },
        ]
      : [
          { value: 'structure', label: t('db.tab.structure') },
          { value: 'query', label: t('db.tab.query') },
          ...(conn.engine === 'sqlite'
            ? []
            : [{ value: 'activity' as const, label: t('db.tab.activity') }]),
          { value: 'diagnostics', label: t('db.tab.diagnostics') },
        ];
  const [tab, setTab] = useState<Tab>(tabs[0]!.value);
  const [ping, setPing] = useState<{ version: string; ms: number } | null>(null);
  const [pingError, setPingError] = useState<string | null>(null);
  const [pinging, setPinging] = useState(true);

  const fetchPing = useCallback(
    () =>
      dbApi
        .ping(sessionId, conn.id)
        .then(
          (p) => {
            setPing({ version: p.version, ms: p.durationMs });
            setPingError(null);
          },
          (e: unknown) => {
            setPing(null);
            setPingError(describeDbError(e));
          },
        )
        .finally(() => setPinging(false)),
    [sessionId, conn.id],
  );

  useEffect(() => {
    void fetchPing();
  }, [fetchPing]);

  const test = () => {
    setPinging(true);
    return fetchPing();
  };

  const where =
    conn.engine === 'sqlite'
      ? conn.database
      : `${conn.user ? `${conn.user}@` : ''}${conn.host || 'localhost'}${conn.port ? `:${conn.port}` : ''}${conn.database ? ` / ${conn.database}` : ''}`;

  return (
    <>
      <Panel
        aria-label={t('ui3.modules.db.connToolbar', { name: conn.name })}
        className="shrink-0"
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Database aria-hidden className="size-(--icon) shrink-0 text-muted-foreground" />
            <span className="truncate">{conn.name}</span>
          </span>
        }
        description={
          <span title={where}>
            {engineLabel(conn.engine)} · {where}
          </span>
        }
        actions={
          <>
            {conn.readOnly ? (
              <Badge variant="info" title={t('db.readOnlyHint')} className="shrink-0">
                {t('db.ro')}
              </Badge>
            ) : (
              <Badge variant="warning" title={t('db.writableHint')} className="shrink-0">
                {t('db.rw')}
              </Badge>
            )}
            {ping && (
              <span
                className="max-w-64 min-w-0 truncate text-caption text-muted-foreground tabular-nums"
                title={ping.version}
              >
                <Zap className="inline size-(--icon-sm) text-success" aria-hidden />{' '}
                {ping.version.slice(0, 60)} · {ping.ms} мс
              </span>
            )}
            <IconButton
              label={t('db.test')}
              icon={<RefreshCw className={cn('size-(--icon)', pinging && 'animate-spin')} />}
              onClick={() => void test()}
            />
          </>
        }
        toolbar={
          <div className="flex h-(--h-toolbar) items-center px-(--pad-x)">
            <SegmentedTabs items={tabs} value={tab} onChange={setTab} aria-label={t('db.tabs')} />
          </div>
        }
      >
        {pingError && (
          <ErrorState
            variant="inline"
            title={t('ui3.modules.db.pingFailed')}
            message={<span className="whitespace-pre-wrap">{pingError}</span>}
            onRetry={() => void test()}
            className="m-2"
          />
        )}
      </Panel>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'structure' && <StructureView sessionId={sessionId} conn={conn} />}
        {tab === 'query' && <QueryView sessionId={sessionId} conn={conn} />}
        {tab === 'keys' && <RedisKeysView sessionId={sessionId} conn={conn} />}
        {tab === 'collections' && <MongoView sessionId={sessionId} conn={conn} />}
        {tab === 'activity' && <ActivityView sessionId={sessionId} conn={conn} />}
        {tab === 'diagnostics' && <DiagnosticsView sessionId={sessionId} conn={conn} />}
      </div>
    </>
  );
}
