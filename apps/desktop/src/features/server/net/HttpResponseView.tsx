import { useMemo, useState } from 'react';
import { Copy } from 'lucide-react';
import type { HttpResponse, NameValue, NetSource } from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { ProgressBar } from '../../../shared/ui/usage-bar';
import { toast } from '../../../stores/toasts';
import { DASH, bytes } from '../../metrics/format';
import {
  TONE_TEXT,
  bodyFormat,
  formatBody,
  formatMs,
  responseCookies,
  statusTone,
  type ResponseCookie,
} from './model';
import { Facts, FailureBox, SourceBadge, TlsView } from './parts';

type RespTab = 'body' | 'headers' | 'cookies' | 'timing' | 'tls' | 'log';
type BodyView = 'pretty' | 'raw';

const STAGES = [
  { key: 'dnsMs', label: 'http.stage.dns' },
  { key: 'connectMs', label: 'http.stage.connect' },
  { key: 'tlsMs', label: 'http.stage.tls' },
  { key: 'waitMs', label: 'http.stage.wait' },
  { key: 'downloadMs', label: 'http.stage.download' },
] as const;

const formatLabel = (f: 'json' | 'xml' | 'text') =>
  f === 'json' ? 'JSON' : f === 'xml' ? 'XML / SOAP' : t('http.body.text');

type HeaderRow = NameValue & { i: number };

const headerCols = (): DataTableColumn<HeaderRow>[] => [
  {
    id: 'name',
    header: t('http.headerName'),
    width: 200,
    grow: 0.5,
    maxWidth: 320,
    cell: (h) => <span className="font-mono text-mono text-muted-foreground">{h.name}</span>,
    sortValue: (h) => h.name.toLowerCase(),
  },
  {
    id: 'value',
    header: t('http.headerValue'),
    width: 320,
    grow: 1,
    maxWidth: 1200,
    selectable: true,
    cell: (h) => <span className="font-mono text-mono">{h.value}</span>,
    sortValue: (h) => h.value,
  },
];

type CookieRow = ResponseCookie & { i: number };

const cookieCols = (): DataTableColumn<CookieRow>[] => [
  {
    id: 'name',
    header: t('ui3.net.http.cookieName'),
    width: 160,
    grow: 0.5,
    maxWidth: 280,
    cell: (c) => <span className="font-mono text-mono">{c.name}</span>,
    sortValue: (c) => c.name,
  },
  {
    id: 'value',
    header: t('http.headerValue'),
    width: 220,
    grow: 1,
    maxWidth: 480,
    selectable: true,
    cell: (c) => <span className="font-mono text-mono">{c.value || DASH}</span>,
    sortValue: (c) => c.value,
  },
  {
    id: 'attrs',
    header: t('ui3.net.http.cookieAttrs'),
    width: 260,
    grow: 1,
    maxWidth: 520,
    cell: (c) => (
      <span className="text-caption text-muted-foreground">{c.attributes.join('; ') || DASH}</span>
    ),
    sortValue: (c) => c.attributes.join(';'),
  },
];

/**
 * The answer (ТЗ §28): status, time, size and where it was sent from; the body
 * formatted (JSON, XML/SOAP) or as received; headers, cookies the server set,
 * the stages of the connection, the TLS session, and why there was no answer
 * (DNS, refused, timeout, TLS, proxy).
 */
export function HttpResponseView({
  response: r,
  sentFrom = null,
  server,
}: {
  response: HttpResponse;
  /** Where the request was sent from (null: not known). */
  sentFrom?: NetSource | null;
  /** The server's name (server source). */
  server?: string;
}) {
  const [tab, setTab] = useState<RespTab>('body');
  const [view, setView] = useState<BodyView>('pretty');
  const format = useMemo(() => bodyFormat(r.body, r.contentType), [r.body, r.contentType]);
  const body = useMemo(
    () => (view === 'raw' ? r.body : formatBody(r.body, r.contentType)),
    [view, r.body, r.contentType],
  );
  const cookies = useMemo(
    () => responseCookies(r.headers).map((c, i) => ({ ...c, i })),
    [r.headers],
  );
  const headers = useMemo(() => r.headers.map((h, i) => ({ ...h, i })), [r.headers]);
  const hCols = useMemo(() => headerCols(), []);
  const cCols = useMemo(() => cookieCols(), []);
  const total = r.timings.totalMs ?? 0;
  const current: RespTab =
    (tab === 'cookies' && cookies.length === 0) || (tab === 'tls' && !r.tls) ? 'body' : tab;

  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(t('net.copied')),
      () => toast.error(t('net.copyFailed')),
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-live="polite">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 text-body">
        <span className={cn('text-heading tabular-nums', TONE_TEXT[statusTone(r.status)])}>
          {r.status !== null ? `${r.status} ${r.reason ?? ''}`.trim() : t('http.noAnswer')}
        </span>
        <span className="text-muted-foreground">
          {t('http.time')}:{' '}
          <span className="text-foreground tabular-nums">{formatMs(r.timings.totalMs)}</span>
        </span>
        <span className="text-muted-foreground">
          {t('http.size')}:{' '}
          <span className="text-foreground tabular-nums">{bytes(r.bodyBytes)}</span>
        </span>
        {r.httpVersion && <span className="text-muted-foreground">{r.httpVersion}</span>}
        {r.remoteAddress && (
          <span
            className="max-w-full truncate font-mono text-mono text-muted-foreground"
            title={r.remoteAddress}
          >
            {r.remoteAddress}
          </span>
        )}
        {sentFrom && <SourceBadge source={sentFrom} server={server} />}
        <span className="text-caption text-muted-foreground">
          {t('http.engine', { engine: r.engine })}
        </span>
      </div>
      {r.failure && <FailureBox failure={r.failure} />}
      {r.redirects.length > 0 && (
        <p className="max-h-16 shrink-0 overflow-y-auto text-caption break-all text-muted-foreground">
          {t('http.redirects', { n: r.redirects.length })}: {r.redirects.join(' → ')}
        </p>
      )}
      <SegmentedTabs<RespTab>
        compact
        className="shrink-0 self-start"
        aria-label={t('http.response')}
        value={current}
        onChange={setTab}
        items={[
          { value: 'body', label: t('http.tab.body') },
          { value: 'headers', label: t('http.tab.headers'), count: r.headers.length },
          ...(cookies.length > 0
            ? [{ value: 'cookies' as const, label: 'Cookies', count: cookies.length }]
            : []),
          { value: 'timing', label: t('http.tab.timing') },
          ...(r.tls ? [{ value: 'tls' as const, label: 'TLS' }] : []),
          { value: 'log', label: t('http.tab.log') },
        ]}
      />
      {current === 'body' && (
        <div className="flex min-h-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 text-caption text-muted-foreground">
            {!r.bodyBinary && r.body && <Badge variant="outline">{formatLabel(format)}</Badge>}
            <span className="min-w-0 flex-1 truncate" title={r.contentType ?? undefined}>
              {r.contentType ?? DASH}
              {r.bodyTruncated && ` · ${t('http.bodyCut', { size: bytes(r.body.length) })}`}
            </span>
            {!r.bodyBinary && r.body && (
              <>
                <SegmentedTabs<BodyView>
                  compact
                  aria-label={t('ui3.net.http.bodyView')}
                  value={view}
                  onChange={setView}
                  items={[
                    { value: 'pretty', label: t('ui3.net.http.pretty') },
                    { value: 'raw', label: t('http.raw') },
                  ]}
                />
                <IconButton
                  label={t('http.copyBody')}
                  icon={<Copy className="size-(--icon)" />}
                  onClick={() => copy(r.body)}
                />
              </>
            )}
          </div>
          {r.bodyBinary ? (
            <p className="text-body text-muted-foreground">
              {t('http.binary', { size: bytes(r.bodyBytes) })}
            </p>
          ) : r.body ? (
            <pre className="min-h-24 flex-1 overflow-auto rounded-lg border border-border px-3 py-2 font-mono text-mono break-all whitespace-pre-wrap select-text">
              {body}
            </pre>
          ) : (
            <p className="text-body text-muted-foreground">{t('http.emptyBody')}</p>
          )}
        </div>
      )}
      {current === 'headers' && (
        <DataTable<HeaderRow>
          label={t('ui3.net.http.headersTable')}
          tableId="net-http-response-headers"
          rows={headers}
          columns={hCols}
          getRowId={(h) => String(h.i)}
          className="min-h-0 flex-1 rounded-lg border border-border"
        />
      )}
      {current === 'cookies' && (
        <DataTable<CookieRow>
          label="Cookies"
          tableId="net-http-response-cookies"
          rows={cookies}
          columns={cCols}
          getRowId={(c) => String(c.i)}
          className="min-h-0 flex-1 rounded-lg border border-border"
        />
      )}
      {current === 'timing' && (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
          {STAGES.map((s) => {
            const v = r.timings[s.key];
            return (
              <div
                key={s.key}
                className="grid grid-cols-[10rem_1fr_5rem] items-center gap-2 text-body"
              >
                <span className="text-muted-foreground">{t(s.label)}</span>
                {v !== null && total > 0 ? (
                  <ProgressBar
                    value={Math.max(0.01, Math.min(1, v / total))}
                    label={t(s.label)}
                    valueText={formatMs(v)}
                  />
                ) : (
                  <span className="text-subtle-foreground">{DASH}</span>
                )}
                <span className="text-right tabular-nums">{v !== null ? formatMs(v) : DASH}</span>
              </div>
            );
          })}
          <div className="grid grid-cols-[10rem_1fr_5rem] items-center gap-2 text-body">
            <span className="text-label">{t('http.stage.total')}</span>
            <span />
            <span className="text-right tabular-nums">{formatMs(r.timings.totalMs)}</span>
          </div>
          {r.redirects.length > 0 && (
            <p className="text-caption text-muted-foreground">{t('http.lastHop')}</p>
          )}
        </div>
      )}
      {current === 'tls' && r.tls && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TlsView report={r.tls} />
        </div>
      )}
      {current === 'log' && (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <Facts
            rows={[
              [
                t('http.effectiveUrl'),
                <span key="u" className="break-all">
                  {r.effectiveUrl}
                </span>,
              ],
            ]}
          />
          <pre className="min-h-24 flex-1 overflow-auto rounded-lg border border-border px-3 py-2 font-mono text-mono break-all whitespace-pre-wrap select-text">
            {r.log.length ? r.log.join('\n') : DASH}
          </pre>
        </div>
      )}
    </div>
  );
}
