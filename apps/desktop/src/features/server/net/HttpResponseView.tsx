import { useMemo, useState } from 'react';
import { Copy } from 'lucide-react';
import type { HttpResponse } from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Checkbox } from '../../../shared/ui/checkbox';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { toast } from '../../../stores/toasts';
import { DASH, bytes } from '../../metrics/format';
import { TONE_TEXT, formatMs, prettyBody, statusTone } from './model';
import { Facts, FailureBox, TlsView } from './parts';

type RespTab = 'body' | 'headers' | 'timing' | 'tls' | 'log';

const STAGES = [
  { key: 'dnsMs', label: 'http.stage.dns', cls: 'bg-chart-1' },
  { key: 'connectMs', label: 'http.stage.connect', cls: 'bg-chart-2' },
  { key: 'tlsMs', label: 'http.stage.tls', cls: 'bg-chart-3' },
  { key: 'waitMs', label: 'http.stage.wait', cls: 'bg-chart-4' },
  { key: 'downloadMs', label: 'http.stage.download', cls: 'bg-chart-5' },
] as const;

/**
 * The answer (ТЗ §11): status, time, size, headers, body, the stages of the
 * connection, the TLS session, and why there was no answer (DNS, refused,
 * timeout, TLS, proxy).
 */
export function HttpResponseView({ response: r }: { response: HttpResponse }) {
  const [tab, setTab] = useState<RespTab>('body');
  const [raw, setRaw] = useState(false);
  const body = useMemo(
    () => (raw ? r.body : prettyBody(r.body, r.contentType)),
    [raw, r.body, r.contentType],
  );
  const total = r.timings.totalMs ?? 0;

  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(t('net.copied')),
      () => toast.error(t('net.copyFailed')),
    );

  return (
    <div className="flex min-h-0 flex-col gap-2" aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body">
        <span className={cn('text-heading tabular-nums', TONE_TEXT[statusTone(r.status)])}>
          {r.status !== null ? `${r.status} ${r.reason ?? ''}` : t('http.noAnswer')}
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
          <span className="font-mono text-mono text-muted-foreground">{r.remoteAddress}</span>
        )}
        <span className="text-caption text-muted-foreground">
          {t('http.engine', { engine: r.engine })}
        </span>
      </div>
      {r.failure && <FailureBox failure={r.failure} />}
      {r.redirects.length > 0 && (
        <p className="text-caption text-muted-foreground break-all">
          {t('http.redirects', { n: r.redirects.length })}: {r.redirects.join(' → ')}
        </p>
      )}
      <SegmentedTabs<RespTab>
        compact
        aria-label={t('http.response')}
        value={tab}
        onChange={setTab}
        items={[
          { value: 'body', label: t('http.tab.body') },
          { value: 'headers', label: t('http.tab.headers'), count: r.headers.length },
          { value: 'timing', label: t('http.tab.timing') },
          ...(r.tls ? [{ value: 'tls' as const, label: 'TLS' }] : []),
          { value: 'log', label: t('http.tab.log') },
        ]}
      />
      {tab === 'body' && (
        <div className="flex min-h-0 flex-col gap-1">
          <div className="flex items-center gap-2 text-caption text-muted-foreground">
            <span className="flex-1">
              {r.contentType ?? DASH}
              {r.bodyTruncated && ` · ${t('http.bodyCut', { size: bytes(r.body.length) })}`}
            </span>
            {!r.bodyBinary && r.body && (
              <>
                <label className="flex items-center gap-1">
                  <Checkbox checked={raw} onCheckedChange={(v) => setRaw(v === true)} />
                  {t('http.raw')}
                </label>
                <IconButton
                  label={t('http.copyBody')}
                  icon={<Copy size={16} />}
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
            <pre className="max-h-[50vh] min-h-24 overflow-auto rounded-md border border-border px-3 py-2 font-mono text-mono whitespace-pre-wrap break-all select-text">
              {body}
            </pre>
          ) : (
            <p className="text-body text-muted-foreground">{t('http.emptyBody')}</p>
          )}
        </div>
      )}
      {tab === 'headers' && (
        <table className="w-full text-body">
          <tbody>
            {r.headers.map((h, i) => (
              <tr
                key={`${h.name}-${i}`}
                className="border-b border-border/60 align-top last:border-0"
              >
                <td className="py-0.5 pr-4 font-mono text-mono whitespace-nowrap text-muted-foreground">
                  {h.name}
                </td>
                <td className="py-0.5 font-mono text-mono break-all select-text">{h.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'timing' && (
        <div className="flex max-w-xl flex-col gap-1.5">
          {STAGES.map((s) => {
            const v = r.timings[s.key];
            return (
              <div
                key={s.key}
                className="grid grid-cols-[10rem_1fr_5rem] items-center gap-2 text-body"
              >
                <span className="text-muted-foreground">{t(s.label)}</span>
                <div className="h-2 rounded-full bg-muted">
                  {v !== null && total > 0 && (
                    <div
                      className={cn('h-2 rounded-full', s.cls)}
                      style={{ width: `${Math.max(1, Math.min(100, (v / total) * 100))}%` }}
                    />
                  )}
                </div>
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
      {tab === 'tls' && r.tls && <TlsView report={r.tls} />}
      {tab === 'log' && (
        <div className="flex flex-col gap-2">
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
          <pre className="max-h-[50vh] overflow-auto rounded-md border border-border px-3 py-2 font-mono text-mono whitespace-pre-wrap break-all select-text">
            {r.log.length ? r.log.join('\n') : DASH}
          </pre>
        </div>
      )}
    </div>
  );
}
