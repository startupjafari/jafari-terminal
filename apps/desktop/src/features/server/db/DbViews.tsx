import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { ChevronLeft, ChevronRight, History, Play, RefreshCw, Trash2 } from 'lucide-react';
import type {
  DbColumn,
  DbConnection,
  DbHistoryEntry,
  DbObject,
  DbQueryResult,
  DbRedisKey,
  DbRedisKeys,
  DbResultSet,
  DbSchema,
  DbTableInfo,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Panel } from '../../../shared/ui/panel';
import { DetailsSkeleton, ListSkeleton, TableSkeleton } from '../../../shared/ui/skeletons';
import { Textarea } from '../../../shared/ui/textarea';
import { Toolbar } from '../../../shared/ui/toolbar';
import { cn } from '../../../shared/lib/utils';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { dbApi } from './api';
import { describeDbError } from './errors';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { ResultTable } from './ResultTable';

const PAGE = 200;

function bytes(n: number | null): string {
  if (n === null) return '';
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

const objId = (o: DbObject) => `${o.schema}\u0001${o.name}`;

/**
 * Loads `fetch` (a memoized callback) whenever it changes; `reload` runs it
 * again with the spinner. State is set only in the promise callbacks.
 */
/**
 * The one selected row of a single-selection list (its details show), or
 * none: Ctrl+click on it clears the selection and the details go.
 */
export function single(selected: readonly string[], focused: string | null): string | null {
  if (selected.length === 0) return null;
  return focused && selected.includes(focused) ? focused : selected[0]!;
}

function useLoad<T>(fetch: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const run = useCallback(
    () =>
      fetch()
        .then(
          (d) => {
            setData(d);
            setError(null);
          },
          (e: unknown) => setError(describeDbError(e)),
        )
        .finally(() => setLoading(false)),
    [fetch],
  );
  useEffect(() => {
    void run();
  }, [run]);
  const reload = useCallback(() => {
    setLoading(true);
    return run();
  }, [run]);
  return { data, error, loading, reload };
}

// ---- structure (SQL) ----------------------------------------------------------------

export function StructureView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const schema = useLoad<DbSchema>(
    useCallback(() => dbApi.schema(sessionId, conn.id), [sessionId, conn.id]),
  );
  const [filter, setFilter] = useState('');
  const [focused, setFocused] = useState<string | null>(null);
  const objects = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const all = schema.data?.objects ?? [];
    return f ? all.filter((o) => `${o.schema}.${o.name}`.toLowerCase().includes(f)) : all;
  }, [schema.data, filter]);
  const obj = schema.data?.objects.find((o) => objId(o) === focused) ?? null;

  const columns = useMemo<DataTableColumn<DbObject>[]>(
    () => [
      {
        id: 'name',
        header: t('db.col.name'),
        width: 220,
        grow: true,
        cell: (o) => o.name,
        sortValue: (o) => o.name,
      },
      {
        id: 'schema',
        header: t('db.col.schema'),
        width: 110,
        cell: (o) => o.schema,
        optional: true,
        sortValue: (o) => o.schema,
      },
      {
        id: 'kind',
        header: t('db.col.kind'),
        width: 90,
        cell: (o) => t(`db.kind.${o.kind}` as MessageKey),
        optional: true,
      },
      {
        id: 'rows',
        header: t('db.col.rows'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (o) => (o.rows === null ? '' : `≈${o.rows.toLocaleString()}`),
        sortValue: (o) => o.rows ?? -1,
        descFirst: true,
      },
      {
        id: 'size',
        header: t('db.col.size'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (o) => bytes(o.bytes),
        sortValue: (o) => o.bytes ?? -1,
        descFirst: true,
      },
    ],
    [],
  );

  return (
    <DetailsSplit
      primary="first"
      direction="horizontal"
      id="db.structure"
      defaultSize={360}
      minSize={240}
      minOtherSize={280}
      label={t('ui3.modules.db.resizeObjects')}
      details={obj && <ObjectView key={objId(obj)} sessionId={sessionId} conn={conn} obj={obj} />}
    >
      <Panel
        aria-label={t('db.tab.structure')}
        className="min-h-0 flex-1"
        toolbar={
          <Toolbar label={t('db.filterTables')} bordered={false} className="gap-1 px-2">
            <SearchInput
              value={filter}
              onValueChange={setFilter}
              placeholder={t('db.filterTables')}
              aria-label={t('db.filterTables')}
              className="min-w-0 flex-1"
            />
            <IconButton
              label={t('caps.refresh')}
              icon={<RefreshCw className={cn('size-(--icon)', schema.loading && 'animate-spin')} />}
              onClick={() => void schema.reload()}
            />
          </Toolbar>
        }
        footer={
          schema.data?.version ? (
            <span className="truncate" title={schema.data.version}>
              {schema.data.version}
            </span>
          ) : undefined
        }
      >
        {schema.error && (
          <ErrorState
            variant="inline"
            title={t('ui3.modules.db.schemaFailed')}
            message={<span className="whitespace-pre-wrap">{schema.error}</span>}
            onRetry={() => void schema.reload()}
            className="m-2"
          />
        )}
        {schema.data?.truncated && (
          <p className="bg-warning/10 px-2 py-1 text-body">{t('db.objectsTruncated')}</p>
        )}
        <div className="min-h-0 flex-1">
          <DataTable
            label={t('db.tab.structure')}
            tableId="db.objects"
            rows={objects}
            columns={columns}
            getRowId={objId}
            selected={focused ? [focused] : []}
            focused={focused}
            onSelectionChange={(sel, f) => setFocused(single(sel, f))}
            typeahead={(o) => o.name}
            loading={schema.loading}
            empty={
              filter.trim() && schema.data?.objects.length ? (
                <EmptyState
                  title={t('ui4.admin.noMatch')}
                  action={
                    <Button onClick={() => setFilter('')}>{t('ui4.admin.resetFilter')}</Button>
                  }
                />
              ) : (
                <EmptyState title={t('db.noObjects')} />
              )
            }
          />
        </div>
      </Panel>
    </DetailsSplit>
  );
}

function ObjectView({
  sessionId,
  conn,
  obj,
}: {
  sessionId: string;
  conn: DbConnection;
  obj: DbObject;
}) {
  const [tab, setTab] = useState<'data' | 'columns'>('data');
  const name = obj.schema ? `${obj.schema}.${obj.name}` : obj.name;
  return (
    <Panel
      aria-label={name}
      className="min-h-0 flex-1"
      title={<span title={name}>{name}</span>}
      actions={
        <SegmentedTabs
          items={[
            { value: 'data', label: t('db.data') },
            { value: 'columns', label: t('db.columns') },
          ]}
          value={tab}
          onChange={setTab}
          aria-label={obj.name}
        />
      }
    >
      {tab === 'data' ? (
        <BrowseView
          sessionId={sessionId}
          conn={conn}
          schema={obj.schema}
          table={obj.name}
          filter=""
        />
      ) : (
        <ColumnsView sessionId={sessionId} conn={conn} obj={obj} />
      )}
    </Panel>
  );
}

function ColumnsView({
  sessionId,
  conn,
  obj,
}: {
  sessionId: string;
  conn: DbConnection;
  obj: DbObject;
}) {
  const info = useLoad<DbTableInfo>(
    useCallback(
      () => dbApi.table(sessionId, conn.id, obj.schema, obj.name),
      [sessionId, conn.id, obj.schema, obj.name],
    ),
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DataTable
        label={t('db.columns')}
        tableId="db.columns"
        rows={info.data?.columns ?? []}
        columns={COLUMN_COLUMNS}
        getRowId={(c) => c.name}
        typeahead={(c) => c.name}
        loading={info.loading}
        error={info.error}
        className="min-h-0 flex-1"
      />
      {info.data && (
        <section
          aria-label={t('db.indexes')}
          className="flex max-h-48 shrink-0 flex-col gap-1 overflow-auto border-t border-border p-(--pad-x)"
        >
          <h4 className="text-label">{t('db.indexes')}</h4>
          {info.data.indexes.rows.length === 0 ? (
            <p className="text-body text-muted-foreground">{t('db.noIndexes')}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {info.data.indexes.rows.map((r, i) => (
                <li key={i} className="font-mono text-mono break-all" data-selectable>
                  {r.filter((v) => v).join(' · ')}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

const COLUMN_COLUMNS: DataTableColumn<DbColumn>[] = [
  {
    id: 'name',
    header: t('db.col.name'),
    width: 200,
    grow: true,
    maxWidth: 400,
    pinned: true,
    selectable: true,
    sortValue: (c) => c.name,
    cell: (c) => (
      <span className="flex min-w-0 items-center gap-1 font-mono">
        <span className="truncate">{c.name}</span>
        {c.primary && (
          <Badge variant="default" className="shrink-0">
            PK
          </Badge>
        )}
      </span>
    ),
  },
  {
    id: 'type',
    header: t('db.col.type'),
    width: 160,
    grow: 0.5,
    maxWidth: 320,
    className: 'font-mono text-mono',
    sortValue: (c) => c.dataType,
    cell: (c) => c.dataType,
  },
  {
    id: 'null',
    header: 'NULL',
    width: 72,
    sortValue: (c) => (c.nullable ? 1 : 0),
    cell: (c) => (c.nullable ? t('db.yes') : t('db.no')),
  },
  {
    id: 'default',
    header: t('db.col.default'),
    width: 200,
    grow: 0.5,
    maxWidth: 480,
    selectable: true,
    className: 'font-mono text-mono',
    sortValue: (c) => c.default,
    cell: (c) => c.default ?? <span className="text-subtle-foreground">—</span>,
  },
];

/** One page of a table's rows (or a collection's documents). */
function BrowseView({
  sessionId,
  conn,
  schema,
  table,
  filter,
}: {
  sessionId: string;
  conn: DbConnection;
  schema: string;
  table: string;
  filter: string;
}) {
  const [offset, setOffset] = useState(0);
  const page = useLoad<DbResultSet>(
    useCallback(
      () => dbApi.browse(sessionId, conn.id, schema, table, filter, offset, PAGE),
      [sessionId, conn.id, schema, table, filter, offset],
    ),
  );
  const count = page.data?.rows.length ?? 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-(--h-toolbar) shrink-0 items-center gap-1 border-b border-border px-(--pad-x) text-caption text-muted-foreground">
        <IconButton
          label={t('db.prevPage')}
          icon={<ChevronLeft className="size-(--icon)" />}
          disabled={offset === 0 || page.loading}
          onClick={() => setOffset(Math.max(0, offset - PAGE))}
        />
        <span>{t('db.rowsRange', { from: count ? offset + 1 : 0, to: offset + count })}</span>
        <IconButton
          label={t('db.nextPage')}
          icon={<ChevronRight className="size-(--icon)" />}
          disabled={count < PAGE || page.loading}
          onClick={() => setOffset(offset + PAGE)}
        />
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw className={cn('size-(--icon)', page.loading && 'animate-spin')} />}
          onClick={() => void page.reload()}
        />
      </div>
      {page.error && (
        <p role="alert" className="p-2 text-body text-destructive whitespace-pre-wrap">
          {page.error}
        </p>
      )}
      {/* First page: the result grid's shape; a refresh keeps the rows shown. */}
      {!page.data && page.loading && !page.error && (
        <TableSkeleton columns={6} className="mt-(--h-md)" />
      )}
      {page.data && (
        <div className="min-h-0 flex-1">
          <ResultTable rs={page.data} label={table} exportName={table} />
        </div>
      )}
    </div>
  );
}

// ---- the SQL editor ---------------------------------------------------------------------

const MAX_ROWS = [
  { value: '100', label: '100' },
  { value: '1000', label: '1 000' },
  { value: '5000', label: '5 000' },
  { value: '10000', label: '10 000' },
] as const;

export function QueryView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const redis = conn.engine === 'redis';
  const [text, setText] = useState('');
  const [maxRows, setMaxRows] = useState<(typeof MAX_ROWS)[number]['value']>('1000');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(0);
  const [history, setHistory] = useState<DbHistoryEntry[] | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const loadHistory = useCallback(
    () =>
      dbApi
        .history(sessionId, conn.id)
        .then(setHistory, (e: unknown) => toast.error(describeDbError(e))),
    [sessionId, conn.id],
  );

  useEffect(() => {
    if (showHistory) void loadHistory();
  }, [showHistory, loadHistory]);

  const run = async () => {
    if (!text.trim() || running) return;
    setRunning(true);
    setError(null);
    try {
      const r = await runConfirmed((c) =>
        dbApi.query(sessionId, conn.id, text, Number(maxRows), c),
      );
      if (r) {
        setResult(r);
        // Show the last statement that returned something.
        const idx = [...r.statements].reverse().findIndex((s) => s.result || s.output || s.error);
        setShown(idx < 0 ? 0 : r.statements.length - 1 - idx);
      }
    } catch (e) {
      setError(describeDbError(e));
    } finally {
      setRunning(false);
      if (showHistory) void loadHistory();
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void run();
    }
  };

  const st = result?.statements[shown];

  // History is a resizable side card, shown only while asked for.
  const historyPanel = showHistory && (
    <Panel
      aria-label={t('db.history')}
      className="min-h-0 flex-1"
      title={t('db.history')}
      actions={
        <IconButton
          label={t('db.clearHistory')}
          icon={<Trash2 className="size-(--icon)" />}
          disabled={!history?.length}
          onClick={() =>
            void dbApi
              .clearHistory(sessionId, conn.id)
              .then(loadHistory)
              .catch((e: unknown) => toast.error(describeDbError(e)))
          }
        />
      }
    >
      {history === null && <ListSkeleton rows={8} />}
      <ul className="min-h-0 flex-1 overflow-auto">
        {history?.length === 0 && (
          <li className="p-2 text-body text-muted-foreground">{t('db.noHistory')}</li>
        )}
        {history?.map((h) => (
          <li key={`${h.at}-${h.text.length}`}>
            <button
              type="button"
              className="w-full border-b border-border px-(--pad-x) py-1 text-left hover:bg-accent"
              onClick={() => setText(h.text)}
              title={t('db.historyUse')}
            >
              <span className="line-clamp-3 font-mono text-mono break-all">{h.text}</span>
              <span
                className={cn('text-caption', h.ok ? 'text-muted-foreground' : 'text-destructive')}
              >
                {new Date(h.at).toLocaleString()} · {h.durationMs} мс
                {h.rows !== null && ` · ${t('db.rows', { n: h.rows })}`}
                {h.write && ` · ${t('db.writeShort')}`}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Panel>
  );

  return (
    <DetailsSplit
      direction="horizontal"
      id="db.queryHistory"
      defaultSize={288}
      minSize={220}
      maxSize={520}
      minOtherSize={360}
      label={t('ui4.admin.resizeHistory')}
      details={historyPanel}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-(--panel-gap)">
        <Panel
          aria-label={redis ? t('db.tab.commands') : t('db.tab.query')}
          className="shrink-0"
          bodyClassName="gap-1 p-2"
        >
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={redis ? t('db.redisPlaceholder') : t('db.sqlPlaceholder')}
            aria-label={redis ? t('db.tab.commands') : t('db.tab.query')}
            className="min-h-28 font-mono text-body"
            rows={6}
            spellCheck={false}
          />
          <div className="flex flex-wrap items-center gap-2 text-body">
            <Button
              variant="primary"
              icon={<Play className="size-(--icon)" />}
              busy={running}
              disabled={!text.trim()}
              onClick={() => void run()}
            >
              {t('db.run')}
            </Button>
            <span className="text-caption text-muted-foreground">Ctrl+Enter</span>
            {!redis && (
              <label className="flex items-center gap-1">
                <span className="text-caption text-muted-foreground">{t('db.maxRows')}</span>
                <Choice
                  value={maxRows}
                  onChange={setMaxRows}
                  options={[...MAX_ROWS]}
                  label={t('db.maxRows')}
                />
              </label>
            )}
            <span
              className={cn('text-caption', conn.readOnly ? 'text-info' : 'text-muted-foreground')}
            >
              {conn.readOnly ? t('db.readOnlyNotice') : t('db.writeNotice')}
            </span>
            <Button
              className="ml-auto"
              icon={<History className="size-(--icon)" />}
              aria-pressed={showHistory}
              onClick={() => setShowHistory(!showHistory)}
            >
              {t('db.history')}
            </Button>
          </div>
          {error && (
            <p
              role="alert"
              className="rounded-lg bg-destructive/10 p-2 text-body whitespace-pre-wrap"
            >
              {error}
            </p>
          )}
        </Panel>
        {result && (
          <Panel aria-label={t('db.result')} className="min-h-0 flex-1">
            <div className="flex min-h-(--h-toolbar) shrink-0 flex-wrap items-center gap-1 border-b border-border px-(--pad-x) py-1">
              {result.statements.map((s, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setShown(i)}
                  aria-pressed={i === shown}
                  title={s.text}
                  className={cn(
                    'h-(--h-control-row) max-w-56 truncate rounded-sm border px-2 text-caption',
                    i === shown ? 'border-primary bg-primary/10' : 'border-border',
                    s.status === 'failed' && 'border-destructive text-destructive',
                    s.status === 'skipped' && 'text-muted-foreground line-through',
                  )}
                >
                  {i + 1}. {s.text}
                </button>
              ))}
              <span className="ml-auto text-caption text-muted-foreground">
                {result.durationMs} мс{result.write && ` · ${t('db.wroteAudited')}`}
                {result.truncated && ` · ${t('db.outputCut')}`}
              </span>
            </div>
            <div className="min-h-0 flex-1">
              {st?.status === 'failed' && (
                <pre
                  role="alert"
                  className="m-2 rounded-lg bg-destructive/10 p-2 font-mono text-mono whitespace-pre-wrap"
                >
                  {st.error}
                </pre>
              )}
              {st?.status === 'skipped' && (
                <p className="p-3 text-body text-muted-foreground">{t('db.skipped')}</p>
              )}
              {st?.status === 'ok' && st.result && (
                <ResultTable rs={st.result} label={t('db.result')} exportName="query" />
              )}
              {st?.status === 'ok' && !st.result && st.output !== null && (
                <pre className="m-2 overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap">
                  {st.output}
                </pre>
              )}
              {st?.status === 'ok' && !st.result && st.output === null && (
                <p className="p-3 text-body text-muted-foreground">
                  {st.affected !== null
                    ? t('db.affected', { n: st.affected })
                    : st.kind === 'read'
                      ? t('db.noRows')
                      : t('db.done')}
                </p>
              )}
            </div>
          </Panel>
        )}
      </div>
    </DetailsSplit>
  );
}

// ---- Redis keys ---------------------------------------------------------------------------

export function RedisKeysView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const [pattern, setPattern] = useState('*');
  const [keys, setKeys] = useState<DbRedisKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [focused, setFocused] = useState<string | null>(null);
  // The answer remembers its key: a stale one is never shown.
  const [got, setGot] = useState<{
    key: string;
    detail: DbRedisKey | null;
    error: string | null;
  } | null>(null);

  const fetchKeys = useCallback(
    (p: string) =>
      dbApi
        .redisKeys(sessionId, conn.id, p, 1000)
        .then(
          (k) => {
            setKeys(k);
            setError(null);
          },
          (e: unknown) => setError(describeDbError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, conn.id],
  );

  useEffect(() => {
    void fetchKeys('*');
  }, [fetchKeys]);

  const scan = (p: string) => {
    setLoading(true);
    return fetchKeys(p);
  };

  useEffect(() => {
    if (!focused) return;
    let live = true;
    dbApi.redisKey(sessionId, conn.id, focused).then(
      (detail) => live && setGot({ key: focused, detail, error: null }),
      (e: unknown) => live && setGot({ key: focused, detail: null, error: describeDbError(e) }),
    );
    return () => {
      live = false;
    };
  }, [sessionId, conn.id, focused]);
  const fresh = got && got.key === focused ? got : null;
  const detail = fresh?.detail ?? null;
  const detailError = fresh?.error ?? null;

  const rows = useMemo(() => (keys?.keys ?? []).map((k) => ({ k })), [keys]);
  const columns = useMemo<DataTableColumn<{ k: string }>[]>(
    () => [
      {
        id: 'key',
        header: t('db.key'),
        width: 300,
        grow: true,
        cell: (r) => r.k,
        sortValue: (r) => r.k,
      },
    ],
    [],
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void scan(pattern);
  };

  const keyPanel = focused && (
    <Panel
      aria-label={focused}
      className="min-h-0 flex-1"
      title={
        <span className="font-mono" title={focused}>
          {focused}
        </span>
      }
      padded
      scroll
    >
      {detailError && (
        <p role="alert" className="text-body text-destructive whitespace-pre-wrap">
          {detailError}
        </p>
      )}
      {!fresh && <DetailsSkeleton rows={4} />}
      {detail && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-body">
            <Badge variant="secondary">{detail.keyType}</Badge>
            <span className="text-caption text-muted-foreground">
              TTL:{' '}
              {detail.ttl === -1 ? t('db.noExpiry') : detail.ttl === null ? '?' : `${detail.ttl} с`}
              {detail.length !== null && ` · ${t('db.length', { n: detail.length })}`}
            </span>
          </div>
          <pre className="overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap">
            {detail.value}
          </pre>
        </div>
      )}
    </Panel>
  );

  return (
    <DetailsSplit
      primary="first"
      direction="horizontal"
      id="db.redisKeys"
      defaultSize={360}
      minSize={240}
      minOtherSize={280}
      label={t('ui3.modules.db.resizeKeys')}
      details={keyPanel}
    >
      <Panel
        aria-label={t('db.tab.keys')}
        className="min-h-0 flex-1"
        toolbar={
          <form onSubmit={submit}>
            <Toolbar label={t('db.pattern')} bordered={false} className="gap-1 px-2">
              <Input
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                aria-label={t('db.pattern')}
                spellCheck={false}
              />
              <Button variant="primary" type="submit" busy={loading}>
                {t('db.scan')}
              </Button>
            </Toolbar>
          </form>
        }
      >
        {keys && (
          <p
            className="truncate px-2 py-1 text-caption text-muted-foreground"
            title={keys.keyspace.join('\n')}
          >
            {keys.keyspace.join(' · ') || t('db.emptyKeyspace')}
            {keys.more && ` · ${t('db.moreKeys')}`}
          </p>
        )}
        {error && (
          <p role="alert" className="p-2 text-body text-destructive whitespace-pre-wrap">
            {error}
          </p>
        )}
        <div className="min-h-0 flex-1">
          <DataTable
            label={t('db.tab.keys')}
            rows={rows}
            columns={columns}
            getRowId={(r) => r.k}
            selected={focused ? [focused] : []}
            focused={focused}
            onSelectionChange={(sel, f) => setFocused(single(sel, f))}
            typeahead={(r) => r.k}
            loading={loading}
            empty={<EmptyState title={t('db.noKeys')} />}
          />
        </div>
      </Panel>
    </DetailsSplit>
  );
}

// ---- MongoDB ---------------------------------------------------------------------------

export function MongoView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const schema = useLoad<DbSchema>(
    useCallback(() => dbApi.schema(sessionId, conn.id), [sessionId, conn.id]),
  );
  const [focused, setFocused] = useState<string | null>(null);
  const [draft, setDraft] = useState('{}');
  const [filter, setFilter] = useState('');
  const obj = schema.data?.objects.find((o) => objId(o) === focused) ?? null;

  const columns = useMemo<DataTableColumn<DbObject>[]>(
    () => [
      {
        id: 'name',
        header: t('db.col.collection'),
        width: 200,
        grow: true,
        cell: (o) => o.name,
        sortValue: (o) => o.name,
      },
      {
        id: 'db',
        header: t('db.col.database'),
        width: 110,
        cell: (o) => o.schema,
        sortValue: (o) => o.schema,
      },
      {
        id: 'rows',
        header: t('db.col.documents'),
        width: 100,
        align: 'end',
        cell: (o) => (o.rows === null ? '' : `≈${o.rows.toLocaleString()}`),
        sortValue: (o) => o.rows ?? -1,
      },
    ],
    [],
  );

  const collectionPanel = obj && (
    <Panel
      aria-label={obj.name}
      className="min-h-0 flex-1"
      title={<span title={`${obj.schema}.${obj.name}`}>{obj.name}</span>}
      description={obj.schema}
      toolbar={
        <form
          className="flex min-h-(--h-toolbar) items-start gap-1 px-2 py-1"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter(draft.trim() === '{}' ? '' : draft.trim());
          }}
        >
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={t('db.mongoFilter')}
            placeholder='{"status": "active"}'
            className="min-h-(--h-md) font-mono text-mono"
            rows={2}
            spellCheck={false}
          />
          <Button variant="primary" type="submit">
            {t('db.find')}
          </Button>
        </form>
      }
    >
      <p className="px-2 pt-1 text-caption text-muted-foreground">{t('db.mongoHint')}</p>
      <BrowseView
        key={`${objId(obj)}-${filter}`}
        sessionId={sessionId}
        conn={conn}
        schema={obj.schema}
        table={obj.name}
        filter={filter}
      />
    </Panel>
  );

  return (
    <DetailsSplit
      primary="first"
      direction="horizontal"
      id="db.mongo"
      defaultSize={340}
      minSize={240}
      minOtherSize={280}
      label={t('ui3.modules.db.resizeCollections')}
      details={collectionPanel}
    >
      <Panel
        aria-label={t('db.tab.collections')}
        className="min-h-0 flex-1"
        footer={schema.data?.version ? `MongoDB ${schema.data.version}` : undefined}
      >
        {schema.error && (
          <ErrorState
            variant="inline"
            title={t('ui3.modules.db.schemaFailed')}
            message={<span className="whitespace-pre-wrap">{schema.error}</span>}
            onRetry={() => void schema.reload()}
            className="m-2"
          />
        )}
        <div className="min-h-0 flex-1">
          <DataTable
            label={t('db.tab.collections')}
            tableId="db.collections"
            rows={schema.data?.objects ?? []}
            columns={columns}
            getRowId={objId}
            selected={focused ? [focused] : []}
            focused={focused}
            onSelectionChange={(sel, f) => {
              setFocused(single(sel, f));
              setDraft('{}');
              setFilter('');
            }}
            typeahead={(o) => o.name}
            loading={schema.loading}
            empty={<EmptyState title={t('db.noObjects')} />}
          />
        </div>
      </Panel>
    </DetailsSplit>
  );
}
