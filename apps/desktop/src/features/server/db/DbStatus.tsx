import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { DbConnection, DbDiagnostics, DbResultSet } from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { t, type MessageKey } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import { cn } from '../../../shared/lib/utils';
import { dbApi } from './api';
import { describeDbError } from './errors';
import { ResultTable } from './ResultTable';
// ── s7d ──
import { useMonitorInterval } from '../perf/intervals';
import { startPoller } from '../perf/poller';
// ── end s7d ──

/** Active connections / sessions / clients (ТЗ §21 «Просмотр активных подключений»). */
export function ActivityView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const [rs, setRs] = useState<DbResultSet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState(false);

  const fetchActivity = useCallback(
    () =>
      dbApi
        .activity(sessionId, conn.id)
        .then(
          (r) => {
            setRs(r);
            setError(null);
          },
          (e: unknown) => setError(describeDbError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, conn.id],
  );

  useEffect(() => {
    void fetchActivity();
  }, [fetchActivity]);

  const load = () => {
    setLoading(true);
    return fetchActivity();
  };

  // ── s7d: live refresh on the shared scheduler ──
  // One request at a time (a slow server is not asked faster than it
  // answers), paused while nobody can see it; interval from Settings.
  const every = useMonitorInterval('dbActivity');
  useEffect(() => {
    if (!live) return;
    const p = startPoller({ key: 'dbActivity', interval: () => every, run: fetchActivity });
    return () => p.stop();
  }, [live, fetchActivity, every]);
  // ── end s7d ──

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-sm">
        <label className="flex items-center gap-1.5">
          <Checkbox checked={live} onCheckedChange={(v) => setLive(v === true)} />
          {t('db.autoRefresh')}
        </label>
        <IconButton
          className="ml-auto"
          label={t('caps.refresh')}
          icon={<RefreshCw className={cn("size-(--icon)", loading && 'animate-spin')} />}
          onClick={() => void load()}
        />
      </div>
      {error && (
        <p role="alert" className="p-3 text-sm text-destructive whitespace-pre-wrap">
          {error}
        </p>
      )}
      {rs && (
        <div className="min-h-0 flex-1">
          <ResultTable rs={rs} label={t('db.tab.activity')} exportName="activity" />
        </div>
      )}
    </div>
  );
}

/** Performance views the user's rights allow; each may fail on its own. */
export function DiagnosticsView({ sessionId, conn }: { sessionId: string; conn: DbConnection }) {
  const [diag, setDiag] = useState<DbDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchDiagnostics = useCallback(
    () =>
      dbApi
        .diagnostics(sessionId, conn.id)
        .then(
          (d) => {
            setDiag(d);
            setError(null);
          },
          (e: unknown) => setError(describeDbError(e)),
        )
        .finally(() => setLoading(false)),
    [sessionId, conn.id],
  );

  useEffect(() => {
    void fetchDiagnostics();
  }, [fetchDiagnostics]);

  const load = () => {
    setLoading(true);
    return fetchDiagnostics();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-sm">
        <span className="text-caption text-muted-foreground">{t('db.diagHint')}</span>
        <IconButton
          className="ml-auto"
          label={t('caps.refresh')}
          icon={<RefreshCw className={cn("size-(--icon)", loading && 'animate-spin')} />}
          onClick={() => void load()}
        />
      </div>
      {error && (
        <p role="alert" className="p-3 text-sm text-destructive whitespace-pre-wrap">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {diag?.sections.map((s) => (
          <section key={s.id} className="border-b border-border">
            <h3 className="px-3 pt-2 text-sm font-medium">{t(`db.diag.${s.id}` as MessageKey)}</h3>
            {s.error && (
              <p className="px-3 py-1 text-sm text-muted-foreground whitespace-pre-wrap">
                {t('db.diagUnavailable')} {s.error}
              </p>
            )}
            {s.result &&
              (s.result.columns.length === 1 && s.result.rows.length === 1 ? (
                <pre className="mx-3 my-2 max-h-80 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                  {s.result.rows[0]?.[0] ?? ''}
                </pre>
              ) : (
                <div className="h-72">
                  <ResultTable
                    rs={s.result}
                    label={t(`db.diag.${s.id}` as MessageKey)}
                    exportName={s.id}
                  />
                </div>
              ))}
          </section>
        ))}
      </div>
    </div>
  );
}
