import type { ReactNode } from 'react';
import { AlertTriangle, CircleSlash, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  NetFailure,
  NetSource,
  NetTlsReport as TlsReport,
} from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { DASH } from '../../metrics/format';
import { TONE_TEXT, daysTone, failureTitle, formatDate, formatMs } from './model';

/** Error text of a failed call: a missing tool is named. */
export function errorText(e: unknown): string {
  const err = toIpcError(e);
  if (err.code === 'net.tool_missing') {
    const tool = typeof err.details?.tool === 'string' ? err.details.tool : '?';
    return t('net.toolMissing', { tool });
  }
  return describeError(e);
}

/** A section that could not load, with «Повторить». */
export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const missing = toIpcError(error).code === 'net.tool_missing';
  return (
    <div className="flex p-4">
      <EmptyState
        icon={missing ? <CircleSlash size={24} /> : <AlertTriangle size={24} />}
        title={missing ? t('net.missingTitle') : t('net.loadFailed')}
        description={errorText(error)}
        action={
          <Button icon={<RefreshCw size={16} />} onClick={onRetry}>
            {t('net.retry')}
          </Button>
        }
      />
    </div>
  );
}

/** «Нет ответа»: what kind of failure and the tool's own words. */
export function FailureBox({ failure }: { failure: NetFailure }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2"
    >
      <AlertTriangle size={16} className="mt-0.5 shrink-0 text-destructive" />
      <div className="min-w-0">
        <p className="text-label text-destructive">{failureTitle(failure)}</p>
        <p className="break-words text-caption text-muted-foreground">{failure.message}</p>
      </div>
    </div>
  );
}

/** The tool's own output, folded. */
export function RawOutput({ text, label }: { text: string; label?: string }) {
  if (!text.trim()) return null;
  return (
    <details className="rounded-md border border-border">
      <summary className="cursor-pointer px-3 py-1.5 text-caption text-muted-foreground select-none">
        {label ?? t('net.raw')}
      </summary>
      <pre className="max-h-80 overflow-auto border-t border-border px-3 py-2 font-mono text-mono whitespace-pre-wrap break-all select-text">
        {text}
      </pre>
    </details>
  );
}

/** Label/value rows. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-body">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words select-text">{v ?? DASH}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Where a check or a request runs. */
export function SourcePicker({
  value,
  onChange,
  serverName,
}: {
  value: NetSource;
  onChange: (v: NetSource) => void;
  serverName?: string;
}) {
  return (
    <Choice<NetSource>
      label={t('net.source')}
      size="md"
      className="w-56"
      value={value}
      onChange={onChange}
      options={[
        { value: 'local', label: t('net.source.local') },
        {
          value: 'server',
          label: serverName
            ? t('net.source.serverNamed', { name: serverName })
            : t('net.source.server'),
        },
      ]}
    />
  );
}

/** A TLS handshake: protocol, cipher, verification and the chain (ТЗ §10, §11). */
export function TlsView({ report }: { report: TlsReport }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {report.verified ? (
          <Badge variant="success">
            <ShieldCheck size={14} />
            {t('net.tls.verified')}
          </Badge>
        ) : (
          <Badge variant="destructive">
            <ShieldAlert size={14} />
            {t('net.tls.notVerified')}
          </Badge>
        )}
        {report.verifyError && (
          <span className="text-caption text-destructive">{report.verifyError}</span>
        )}
      </div>
      <Facts
        rows={[
          [t('net.tls.protocol'), report.protocol],
          [t('net.tls.cipher'), report.cipher],
          [t('net.tls.alpn'), report.alpn],
          [t('net.tls.sni'), report.serverName],
          [t('net.tls.address'), report.address],
          [
            t('net.tls.handshake'),
            report.handshakeMs !== null ? formatMs(report.handshakeMs) : null,
          ],
        ]}
      />
      {report.chain.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="text-label">{t('net.tls.chain', { n: report.chain.length })}</p>
          {report.chain.map((c, i) => (
            <div key={`${c.sha256}-${i}`} className="rounded-md border border-border px-3 py-2">
              <p className="text-label break-words">
                {c.commonName ?? c.subject}
                {c.isCa && <span className="ml-2 text-caption text-muted-foreground">CA</span>}
                {c.selfSigned && (
                  <span className="ml-2 text-caption text-muted-foreground">
                    {t('net.tls.selfSigned')}
                  </span>
                )}
              </p>
              <Facts
                rows={[
                  [t('net.tls.subject'), c.subject],
                  [t('net.tls.issuer'), c.issuer],
                  [
                    t('net.tls.valid'),
                    <span key="v">
                      {formatDate(c.notBefore)} — {formatDate(c.notAfter)}{' '}
                      <span className={cn('text-caption', TONE_TEXT[daysTone(c.daysLeft)])}>
                        {c.daysLeft < 0
                          ? t('net.tls.expired', { n: -c.daysLeft })
                          : t('net.tls.daysLeft', { n: c.daysLeft })}
                      </span>
                    </span>,
                  ],
                  [t('net.tls.names'), [...c.dnsNames, ...c.ipAddresses].join(', ') || null],
                  [t('net.tls.key'), `${c.publicKey}, ${c.signatureAlgorithm}`],
                  [
                    t('net.tls.serial'),
                    <span key="s" className="font-mono text-mono">
                      {c.serial}
                    </span>,
                  ],
                  [
                    t('net.tls.sha256'),
                    <span key="f" className="font-mono text-mono break-all">
                      {c.sha256}
                    </span>,
                  ],
                ]}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
