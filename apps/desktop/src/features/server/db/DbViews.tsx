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
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Textarea } from '../../../shared/ui/textarea';
import { cn } from '../../../shared/lib/utils';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { dbApi } from './api';
import { describeDbError } from './errors';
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
    <div className="flex h-full min-h-0">
      <div className="flex w-[40%] min-w-64 flex-col border-r border-border">
        <div className="flex shrink-0 items-center gap-1 border-b border-border p-1.5">
          <Input
            size="sm"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('db.filterTables')}
            aria-label={t('db.filterTables')}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={cn("size-(--icon)", schema.loading && 'animate-spin')} />}
            onClick={() => void schema.reload()}
          />
        </div>
        {schema.error && (
          <p role="alert" className="p-2 text-sm text-destructive whitespace-pre-wrap">
            {schema.error}
          </p>
        )}
        {schema.data?.truncated && (
          <p className="bg-warning/10 px-2 py-1 text-sm">{t('db.objectsTruncated')}</p>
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
            onSelectionChange={(_s, f) => setFocused(f)}
            typeahead={(o) => o.name}
            empty={
              <p className="p-3 text-sm text-muted-foreground">
                {schema.loading ? t('git.loading') : t('db.noObjects')}
              </p>
            }
          />
        </div>
        {schema.data?.version && (
          <p
            className="truncate border-t border-border px-2 py-1 text-caption text-muted-foreground"
            title={schema.data.version}
          >
            {schema.data.version}
          </p>
        )}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {obj ? (
          <ObjectView key={objId(obj)} sessionId={sessionId} conn={conn} obj={obj} />
        ) : (
          <p className="p-3 text-sm text-muted-foreground">{t('db.pickTable')}</p>
        )}
      </div>
    </div>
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
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
        <span className="truncate text-sm font-medium">
          {obj.schema ? `${obj.schema}.${obj.name}` : obj.name}
        </span>
        <SegmentedTabs
          compact
          className="ml-auto"
          items={[
            { value: 'data', label: t('db.data') },
            { value: 'columns', label: t('db.columns') },
          ]}
          value={tab}
          onChange={setTab}
          aria-label={obj.name}
        />
      </div>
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
    </div>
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
    <div className="min-h-0 flex-1 overflow-auto p-2">
      {info.error && (
        <p role="alert" className="text-sm text-destructive whitespace-pre-wrap">
          {info.error}
        </p>
      )}
      {info.loading && !info.data && (
        <p className="text-sm text-muted-foreground">{t('git.loading')}</p>
      )}
      {info.data && (
        <>
          <table className="w-full text-sm" aria-label={t('db.columns')}>
            <thead>
              <tr className="text-left text-caption text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t('db.col.name')}</th>
                <th className="py-1 pr-3 font-medium">{t('db.col.type')}</th>
                <th className="py-1 pr-3 font-medium">NULL</th>
                <th className="py-1 font-medium">{t('db.col.default')}</th>
              </tr>
            </thead>
            <tbody>
              {info.data.columns.map((c) => (
                <tr key={c.name} className="border-t border-border">
                  <td className="py-1 pr-3 font-mono">
                    {c.name} {c.primary && <Badge variant="default">PK</Badge>}
                  </td>
                  <td className="py-1 pr-3 font-mono text-xs">{c.dataType}</td>
                  <td className="py-1 pr-3">{c.nullable ? t('db.yes') : t('db.no')}</td>
                  <td className="py-1 font-mono text-xs break-all">{c.default ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h4 className="mt-3 mb-1 text-sm font-medium">{t('db.indexes')}</h4>
          {info.data.indexes.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('db.noIndexes')}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {info.data.indexes.rows.map((r, i) => (
                <li key={i} className="font-mono text-xs break-all">
                  {r.filter((v) => v).join(' · ')}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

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
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1 text-caption text-muted-foreground">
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
          icon={<RefreshCw className={cn("size-(--icon)", page.loading && 'animate-spin')} />}
          onClick={() => void page.reload()}
        />
      </div>
      {page.error && (
        <p role="alert" className="p-2 text-sm text-destructive whitespace-pre-wrap">
          {page.error}
        </p>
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

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-col gap-1 border-b border-border p-2">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={redis ? t('db.redisPlaceholder') : t('db.sqlPlaceholder')}
            aria-label={redis ? t('db.tab.commands') : t('db.tab.query')}
            className="min-h-28 font-mono text-sm"
            rows={6}
            spellCheck={false}
          />
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Button
              size="sm"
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
                  size="sm"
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
              size="sm"
              variant="ghost"
              className="ml-auto"
              icon={<History className="size-(--icon)" />}
              aria-pressed={showHistory}
              onClick={() => setShowHistory(!showHistory)}
            >
              {t('db.history')}
            </Button>
          </div>
        </div>
        {error && (
          <p
            role="alert"
            className="border-b border-border bg-destructive/10 p-2 text-sm whitespace-pre-wrap"
          >
            {error}
          </p>
        )}
        {result && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
              {result.statements.map((s, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setShown(i)}
                  aria-pressed={i === shown}
                  title={s.text}
                  className={cn(
                    'max-w-56 truncate rounded-sm border px-1.5 py-0.5 text-caption',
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
                  className="m-2 rounded-md bg-destructive/10 p-2 font-mono text-xs whitespace-pre-wrap"
                >
                  {st.error}
                </pre>
              )}
              {st?.status === 'skipped' && (
                <p className="p-3 text-sm text-muted-foreground">{t('db.skipped')}</p>
              )}
              {st?.status === 'ok' && st.result && (
                <ResultTable rs={st.result} label={t('db.result')} exportName="query" />
              )}
              {st?.status === 'ok' && !st.result && st.output !== null && (
                <pre className="m-2 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                  {st.output}
                </pre>
              )}
              {st?.status === 'ok' && !st.result && st.output === null && (
                <p className="p-3 text-sm text-muted-foreground">
                  {st.affected !== null
                    ? t('db.affected', { n: st.affected })
                    : st.kind === 'read'
                      ? t('db.noRows')
                      : t('db.done')}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      {showHistory && (
        <aside
          className="flex w-72 shrink-0 flex-col border-l border-border"
          aria-label={t('db.history')}
        >
          <div className="flex items-center border-b border-border px-2 py-1 text-sm font-medium">
            <span className="flex-1">{t('db.history')}</span>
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
          </div>
          <ul className="min-h-0 flex-1 overflow-auto">
            {history?.length === 0 && (
              <li className="p-2 text-sm text-muted-foreground">{t('db.noHistory')}</li>
            )}
            {history?.map((h) => (
              <li key={`${h.at}-${h.text.length}`}>
                <button
                  type="button"
                  className="w-full border-b border-border px-2 py-1 text-left hover:bg-muted"
                  onClick={() => setText(h.text)}
                  title={t('db.historyUse')}
                >
                  <span className="line-clamp-3 font-mono text-xs break-all">{h.text}</span>
                  <span
                    className={cn(
                      'text-caption',
                      h.ok ? 'text-muted-foreground' : 'text-destructive',
                    )}
                  >
                    {new Date(h.at).toLocaleString()} · {h.durationMs} мс
                    {h.rows !== null && ` · ${t('db.rows', { n: h.rows })}`}
                    {h.write && ` · ${t('db.writeShort')}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </div>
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

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-[40%] min-w-64 flex-col border-r border-border">
        <form
          onSubmit={submit}
          className="flex shrink-0 items-center gap-1 border-b border-border p-1.5"
        >
          <Input
            size="sm"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            aria-label={t('db.pattern')}
            spellCheck={false}
          />
          <Button size="sm" type="submit" busy={loading}>
            {t('db.scan')}
          </Button>
        </form>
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
          <p role="alert" className="p-2 text-sm text-destructive whitespace-pre-wrap">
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
            onSelectionChange={(_s, f) => setFocused(f)}
            typeahead={(r) => r.k}
            empty={
              <p className="p-3 text-sm text-muted-foreground">
                {loading ? t('git.loading') : t('db.noKeys')}
              </p>
            }
          />
        </div>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
        {!focused && <p className="text-sm text-muted-foreground">{t('db.pickKey')}</p>}
        {detailError && (
          <p role="alert" className="text-sm text-destructive whitespace-pre-wrap">
            {detailError}
          </p>
        )}
        {detail && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono font-medium break-all">{detail.key}</span>
              <Badge variant="secondary">{detail.keyType}</Badge>
              <span className="text-caption text-muted-foreground">
                TTL:{' '}
                {detail.ttl === -1
                  ? t('db.noExpiry')
                  : detail.ttl === null
                    ? '?'
                    : `${detail.ttl} с`}
                {detail.length !== null && ` · ${t('db.length', { n: detail.length })}`}
              </span>
            </div>
            <pre className="overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
              {detail.value}
            </pre>
          </div>
        )}
      </div>
    </div>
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

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-[38%] min-w-64 flex-col border-r border-border">
        {schema.error && (
          <p role="alert" className="p-2 text-sm text-destructive whitespace-pre-wrap">
            {schema.error}
          </p>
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
            onSelectionChange={(_s, f) => {
              setFocused(f);
              setDraft('{}');
              setFilter('');
            }}
            typeahead={(o) => o.name}
            empty={
              <p className="p-3 text-sm text-muted-foreground">
                {schema.loading ? t('git.loading') : t('db.noObjects')}
              </p>
            }
          />
        </div>
        {schema.data?.version && (
          <p className="border-t border-border px-2 py-1 text-caption text-muted-foreground">
            MongoDB {schema.data.version}
          </p>
        )}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {obj ? (
          <>
            <form
              className="flex shrink-0 items-start gap-1 border-b border-border p-1.5"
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
                className="min-h-9 font-mono text-xs"
                rows={2}
                spellCheck={false}
              />
              <Button size="sm" type="submit">
                {t('db.find')}
              </Button>
            </form>
            <p className="px-2 pt-1 text-caption text-muted-foreground">{t('db.mongoHint')}</p>
            <BrowseView
              key={`${objId(obj)}-${filter}`}
              sessionId={sessionId}
              conn={conn}
              schema={obj.schema}
              table={obj.name}
              filter={filter}
            />
          </>
        ) : (
          <p className="p-3 text-sm text-muted-foreground">{t('db.pickCollection')}</p>
        )}
      </div>
    </div>
  );
}
