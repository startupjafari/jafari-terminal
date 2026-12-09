import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react';
import { Globe } from 'lucide-react';
import type { TlsReport, TlsState } from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Field, TextInput } from '../../../components/Field';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { DetailsSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { certsApi } from './api';
import { CertDetails, type Verification } from './CertDetails';
import { CertTable, fitTableHeight, type CertRow } from './CertTable';
import type { CertsCtx } from './context';
import { TLS_EXPLAIN, verifyCodeKey } from './explain';
import { chainOrdered, formatDate } from './model';
import { useLatest } from './useLatest';
// ── s7a: links ──
import { LinkButton } from '../links/LinkButton';
// ── end s7a ──

export const TLS_STATE: Record<TlsState, MessageKey> = {
  connected: 'certs.tls.connected',
  dnsFailed: 'certs.tls.dnsFailed',
  refused: 'certs.tls.refused',
  unreachable: 'certs.tls.unreachable',
  handshakeFailed: 'certs.tls.handshakeFailed',
  noTool: 'certs.noOpenssl',
};

/** A port the form accepts. */
export function parsePort(v: string): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-caption break-words">{children}</dd>
    </>
  );
}

function Ok({ ok, children }: { ok: boolean; children: string }) {
  return <StatusIndicator status={ok ? 'ok' : 'error'} label={children} title={children} tone />;
}

/** What the server-side trust check says about the certificate at `index` of the chain. */
function tlsVerification(r: TlsReport, index: number): Verification {
  if (r.verifyCode === null)
    return { status: 'unknown', text: t('ui3.security.certs.notVerified') };
  if (r.verifyCode === 0) return { status: 'ok', text: t('ui3.security.tls.trustedByServer') };
  return index === 0
    ? { status: 'error', text: t(verifyCodeKey(r.verifyCode)) }
    : { status: 'warning', text: t('ui3.security.certs.chainFailed') };
}

function Report({ ctx, r }: { ctx: CertsCtx; r: TlsReport }) {
  const ordered = useMemo(
    () => chainOrdered(r.certificates, r.chain.order),
    [r.certificates, r.chain.order],
  );
  const rows = useMemo<CertRow[]>(
    () => ordered.map((c, i) => ({ id: String(i), cert: c, note: String(i) })),
    [ordered],
  );
  const [selected, setSelected] = useState<string | null>(rows.length ? '0' : null);
  const cert = selected !== null ? ordered[Number(selected)] : undefined;
  const connected = r.state === 'connected';
  const untrusted = connected && r.verifyCode !== null && r.verifyCode !== 0;
  const mismatch = connected && r.hostname !== null && !r.hostname.matches;
  return (
    <div className="flex flex-col gap-3">
      {r.state !== 'connected' && (
        <ErrorState
          variant="inline"
          title={t(TLS_STATE[r.state])}
          message={t(TLS_EXPLAIN[r.state], { target: r.target })}
          details={[r.target, r.message].filter(Boolean).join('\n') || undefined}
        />
      )}
      {untrusted && (
        <ErrorState
          variant="inline"
          title={t('ui3.security.tls.untrustedTitle')}
          message={t(verifyCodeKey(r.verifyCode))}
          details={`verify ${r.verifyCode}: ${r.verifyMessage ?? t('certs.tls.untrusted')}`}
        />
      )}
      {mismatch && r.hostname && (
        <ErrorState
          variant="inline"
          title={t('certs.hostname.noMatch', { host: r.hostname.host })}
          message={t('ui3.security.tls.why.hostname', { host: r.hostname.host })}
          details={r.certificates[0]?.subjectAltNames.join(', ') || undefined}
        />
      )}
      <dl className="grid grid-cols-[minmax(8rem,max-content)_1fr] gap-x-3 gap-y-1">
        <Line label={t('certs.tls.target')}>
          <span className="font-mono">{r.target}</span>
          {r.serverName && r.serverName !== r.target && (
            <span className="text-muted-foreground"> · SNI {r.serverName}</span>
          )}
        </Line>
        {connected && (
          <>
            <Line label={t('certs.tls.state')}>
              <Ok ok>{t(TLS_STATE[r.state])}</Ok>
            </Line>
            <Line label={t('certs.tls.protocol')}>{r.protocol ?? '—'}</Line>
            <Line label={t('certs.tls.cipher')}>{r.cipher ?? '—'}</Line>
            {r.tempKey && <Line label={t('certs.tls.tempKey')}>{r.tempKey}</Line>}
            {r.peerSignature && <Line label={t('certs.tls.peerSig')}>{r.peerSignature}</Line>}
            <Line label={t('certs.tls.trust')}>
              {r.verifyCode === null ? (
                <StatusIndicator status="unknown" label={t('ui3.security.certs.notVerified')} />
              ) : (
                <Ok ok={r.verifyCode === 0}>
                  {r.verifyCode === 0
                    ? t('certs.tls.trusted')
                    : `${r.verifyCode}: ${r.verifyMessage ?? t('certs.tls.untrusted')}`}
                </Ok>
              )}
            </Line>
            {r.hostname && (
              <Line label={t('certs.tls.hostname')}>
                <Ok ok={r.hostname.matches}>
                  {(r.hostname.matches
                    ? t('certs.hostname.matches', { name: r.hostname.matchedBy ?? '' })
                    : t('certs.hostname.noMatch', { host: r.hostname.host })) +
                    (r.hostname.legacyCommonName ? ` ${t('certs.hostname.legacy')}` : '')}
                </Ok>
              </Line>
            )}
            <Line label={t('certs.tls.chain')}>
              <StatusIndicator
                status={r.chain.complete ? 'ok' : 'warning'}
                label={r.chain.complete ? t('certs.chain.complete') : t('certs.chain.incomplete')}
              />
            </Line>
          </>
        )}
        <Line label={t('certs.tls.checkedAt')}>{formatDate(r.checkedAt)}</Line>
      </dl>
      {rows.length > 0 && (
        <div
          className="flex min-h-0 shrink-0 flex-col overflow-hidden rounded-lg border border-border [--dt-bg:var(--card)]"
          style={fitTableHeight(rows.length, 6)}
        >
          <CertTable
            label={t('certs.tls.chain')}
            rows={rows}
            selected={selected}
            onSelect={setSelected}
            noteHeader={t('certs.col.depth')}
          />
        </div>
      )}
      {cert && (
        <CertDetails
          cert={cert}
          gostAvailable={ctx.env?.gost}
          verification={tlsVerification(r, Number(selected))}
        />
      )}
    </div>
  );
}

/** `openssl s_client` from the server: what a client there sees (ТЗ §14). */
export function TlsTab({
  ctx,
  // ── s7a: links ──
  initial,
  // ── end s7a ──
}: {
  ctx: CertsCtx;
  // ── s7a: links ──
  /** A host a link asked to check (a read: it runs at once). */
  initial?: { host: string; port: number };
  // ── end s7a ──
}) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(String(initial?.port ?? 443));
  const [sni, setSni] = useState('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<TlsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useLatest();
  const p = parsePort(port);
  const run = async () => {
    if (!p || !host.trim()) return;
    const id = latest.begin();
    setBusy(true);
    setError(null);
    try {
      const r = await certsApi.tls(ctx.sessionId, host.trim(), p, sni.trim() || null);
      if (latest.isCurrent(id)) setReport(r);
    } catch (e) {
      if (latest.isCurrent(id)) setError(describeError(e));
    } finally {
      if (latest.isCurrent(id)) setBusy(false);
    }
  };
  // ── s7a: links ──
  const autoRun = useEffectEvent(() => void run());
  useEffect(() => {
    // Once, for the host the link brought (the tab is keyed per link); a
    // timer, so a double mount (StrictMode) cancels the first.
    if (!initial) return;
    const id = setTimeout(autoRun, 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // ── end s7a ──
  const linkable = !!(report && ctx.tabId && p && host.trim());
  return (
    <PanelLayout>
      <Panel title={t('certs.tab.tls')} padded className="shrink-0">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <Field label={t('certs.tls.host')} className="min-w-48 flex-2">
            {(id) => (
              <TextInput
                id={id}
                className="font-mono"
                placeholder="example.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('certs.tls.port')} className="w-24">
            {(id) => (
              <TextInput
                id={id}
                inputMode="numeric"
                value={port}
                aria-invalid={!p}
                onChange={(e) => setPort(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('certs.tls.sni')} className="min-w-40 flex-1">
            {(id) => (
              <TextInput
                id={id}
                className="font-mono"
                placeholder={t('certs.tls.sniPlaceholder')}
                value={sni}
                onChange={(e) => setSni(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" busy={busy} disabled={!p || !host.trim()}>
            {t('certs.tls.run')}
          </Button>
        </form>
      </Panel>
      <Panel
        className="flex-1"
        title={t('ui3.security.tls.result')}
        description={report ? report.target : undefined}
        actions={
          linkable ? (
            // ── s7a: links ── the same check from «Сеть» (from this computer too)
            <LinkButton
              tabId={ctx.tabId!}
              sessionId={ctx.sessionId}
              label={t('links.tlsCheck')}
              intent={{ section: 'network', diag: { tool: 'tls', host: host.trim(), port: p! } }}
            />
          ) : undefined
        }
        padded
        scroll
        bodyClassName="gap-3"
      >
        {error && (
          <ErrorState
            variant="inline"
            title={t('ui3.security.tls.failed')}
            message={t('ui3.security.tls.failedHint')}
            details={error}
            onRetry={() => void run()}
          />
        )}
        {report ? (
          <Report key={report.checkedAt} ctx={ctx} r={report} />
        ) : busy ? (
          // The first check: the shape of the report while the handshake runs.
          <DetailsSkeleton rows={8} className="p-0" />
        ) : (
          !error && (
            <EmptyState
              icon={<Globe size={24} />}
              title={t('certs.tls.emptyTitle')}
              description={t('certs.tls.emptyHint')}
            />
          )
        )}
      </Panel>
    </PanelLayout>
  );
}
