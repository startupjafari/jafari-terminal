import type { ReactNode } from 'react';
import { Monitor, Server, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  NetFailure,
  NetSource,
  NetTlsReport as TlsReport,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../../components/Choice';
import { describeError, toIpcError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { ErrorState } from '../../../shared/ui/error-state';
import { useLayout } from '../../../stores/layout';
import { specLabel } from '../../workspace/titles';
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
    <ErrorState
      title={missing ? t('net.missingTitle') : t('net.loadFailed')}
      message={errorText(error)}
      onRetry={onRetry}
      retryLabel={t('net.retry')}
    />
  );
}

/** «Нет ответа»: what kind of failure and the tool's own words. */
export function FailureBox({ failure }: { failure: NetFailure }) {
  return <ErrorState variant="inline" title={failureTitle(failure)} message={failure.message} />;
}

/** The profile name of the server this session is connected to ('' when unknown). */
export function useServerName(sessionId: string): string {
  return useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ? specLabel(pane.spec) : '';
  });
}

/**
 * Where a check or a request runs — always shown next to the result and the
 * run button (ТЗ §27, §28): an icon and words, not a colour.
 */
export function SourceBadge({
  source,
  server,
  className,
}: {
  source: NetSource;
  /** The server's name (server source). */
  server?: string | null;
  className?: string;
}) {
  const label =
    source === 'local'
      ? t('ui3.net.runsOn.local')
      : server
        ? t('ui3.net.runsOn.serverNamed', { name: server })
        : t('ui3.net.runsOn.server');
  return (
    <Badge
      variant={source === 'local' ? 'secondary' : 'info'}
      className={cn('max-w-full', className)}
      title={label}
    >
      {source === 'local' ? (
        <Monitor className="size-(--icon-sm) shrink-0" aria-hidden />
      ) : (
        <Server className="size-(--icon-sm) shrink-0" aria-hidden />
      )}
      <span className="truncate">{label}</span>
    </Badge>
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
  className = 'w-56',
}: {
  value: NetSource;
  onChange: (v: NetSource) => void;
  serverName?: string;
  className?: string;
}) {
  return (
    <Choice<NetSource>
      label={t('net.source')}
      size="md"
      className={className}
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
            <ShieldCheck className="size-(--icon-sm)" />
            {t('net.tls.verified')}
          </Badge>
        ) : (
          <Badge variant="destructive">
            <ShieldAlert className="size-(--icon-sm)" />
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
