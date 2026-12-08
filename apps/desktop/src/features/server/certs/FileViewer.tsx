import { useCallback, useMemo, useState } from 'react';
import { KeyRound, TriangleAlert } from 'lucide-react';
import type { CertFile, CertInfo, SudoChoice, VerifyReport } from '@jafari-terminal/shared-types';

import { Spinner } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { ErrorState } from '../../../shared/ui/error-state';
import { LoadingState } from '../../../shared/ui/loading-state';
import { formatSize } from '../../files/format';
import { certsApi } from './api';
import { CertDetails, type Verification } from './CertDetails';
import { CertTable, fitTableHeight, type CertRow } from './CertTable';
import { verifyCodeKey } from './explain';
import { KeystoreView } from './KeystoreView';
import type { CertsCtx } from './context';
import { KIND_LABEL, chainOrdered, viewFor } from './model';
import { CertTools } from './Tools';
import { useLoad } from './useLoad';

/**
 * What the last chain check of the file says about the certificate at
 * `index` (chain order: 0 — the leaf, as OpenSSL counts depth).
 */
export function verificationOf(
  report: VerifyReport | null,
  index: number,
  cert: CertInfo,
): Verification | undefined {
  if (!report) return undefined;
  if (report.state === 'noTool') return { status: 'unknown', text: t('certs.noOpenssl') };
  if (report.state === 'ok') return { status: 'ok', text: t('ui3.security.certs.chainOk') };
  const own = report.issues.filter((i) => i.depth === index);
  if (own.length > 0)
    return { status: 'error', text: own.map((i) => t(verifyCodeKey(i.code))).join(' ') };
  if (cert.validity === 'expired')
    return { status: 'error', text: t('ui3.security.certs.v.expired') };
  return { status: 'warning', text: t('ui3.security.certs.chainFailed') };
}

/** A PEM/DER file: its certificates in chain order, the selected one's details and tools. */
function CertificatesView({ ctx, file }: { ctx: CertsCtx; file: CertFile }) {
  const ordered = useMemo(
    () => chainOrdered(file.certificates, file.chain.order),
    [file.certificates, file.chain.order],
  );
  const rows = useMemo<CertRow[]>(() => {
    const inChain = file.chain.order.length;
    return ordered.map((c, i) => ({
      id: String(i),
      cert: c,
      note:
        i >= inChain
          ? t('certs.chain.unrelated')
          : i === 0
            ? t('certs.chain.leaf')
            : c.selfIssued
              ? t('certs.chain.root')
              : t('certs.chain.intermediate'),
    }));
  }, [ordered, file.chain.order.length]);
  const [selected, setSelected] = useState<string | null>(rows.length ? '0' : null);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const index = selected !== null ? Number(selected) : -1;
  const cert = index >= 0 ? (ordered[index] ?? null) : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-caption">
        {file.certificates.length > 1 && (
          <Badge variant={file.chain.complete ? 'success' : 'warning'}>
            {file.chain.complete ? t('certs.chain.complete') : t('certs.chain.incomplete')}
          </Badge>
        )}
        {file.chain.unrelated.length > 0 && (
          <Badge variant="secondary">
            {t('certs.chain.unrelatedCount', { n: file.chain.unrelated.length })}
          </Badge>
        )}
        {file.privateKeys > 0 && (
          <Badge variant="warning">
            <KeyRound size={12} />
            {t('certs.privateKeys', { n: file.privateKeys })}
            {file.encryptedKeys > 0 && ` · ${t('certs.encryptedKeys', { n: file.encryptedKeys })}`}
          </Badge>
        )}
      </div>
      {file.privateKeys > 0 && (
        <p className="text-caption text-muted-foreground">{t('certs.keysNotRead')}</p>
      )}
      {file.errors.length > 0 && (
        <ErrorState
          variant="inline"
          title={t('ui3.security.certs.decodeErrors', { n: file.errors.length })}
          message={t('ui3.security.certs.decodeErrorsHint')}
          details={file.errors.slice(0, 10).join('\n')}
        />
      )}
      {file.truncated && <p className="text-caption text-warning">{t('certs.truncated')}</p>}
      {rows.length > 0 && (
        <div
          className="flex min-h-0 shrink-0 flex-col overflow-hidden rounded-lg border border-border [--dt-bg:var(--card)]"
          style={fitTableHeight(rows.length, 8)}
        >
          <CertTable
            label={t('certs.list')}
            rows={rows}
            selected={selected}
            onSelect={setSelected}
            noteHeader={t('certs.col.role')}
          />
        </div>
      )}
      {cert && (
        <CertDetails
          cert={cert}
          gostAvailable={ctx.env?.gost}
          verification={verificationOf(report, index, cert)}
        />
      )}
      <CertTools ctx={ctx} file={file} cert={cert} certs={ordered} onVerified={setReport} />
    </div>
  );
}

/**
 * One file of the server, inspected: certificates, a key store, or why not.
 * Mount it keyed by path (and a reopen counter): a new path starts clean.
 */
export function FileViewer({ ctx, path }: { ctx: CertsCtx; path: string }) {
  const { sessionId, sudo } = ctx;
  const sudoKey = JSON.stringify(sudo);
  const fetchFile = useCallback(
    () => certsApi.inspect(sessionId, path, JSON.parse(sudoKey) as SudoChoice),
    [sessionId, path, sudoKey],
  );
  const load = useLoad(fetchFile);

  if (load.error) {
    return (
      <ErrorState
        title={t('certs.readFailed')}
        details={load.error}
        onRetry={load.reload}
        retrying={load.loading}
      />
    );
  }
  const file: CertFile | undefined = load.data;
  if (!file) {
    return <LoadingState variant="block" label={t('certs.reading')} />;
  }
  const view = viewFor(file);
  return (
    <div className="flex flex-col gap-2" aria-busy={load.loading}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 truncate font-mono text-body select-text" title={file.path}>
          {file.path}
        </p>
        <Badge variant="outline">{t(KIND_LABEL[file.kind])}</Badge>
        {file.size > 0 && (
          <span className="text-caption text-muted-foreground">{formatSize(file.size)}</span>
        )}
        {load.loading && <Spinner />}
      </div>
      {view.kind === 'certificates' && <CertificatesView key={file.path} ctx={ctx} file={file} />}
      {view.kind === 'keystore' && (
        <KeystoreView key={file.path} ctx={ctx} path={file.path} type={view.type} />
      )}
      {view.kind === 'state' && (
        <p className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-body">
          <TriangleAlert aria-hidden className="mt-0.5 size-(--icon) shrink-0 text-warning" />
          <span>
            {t(view.message)}
            {view.sudoHint && ` ${t('certs.useSudo')}`}
          </span>
        </p>
      )}
    </div>
  );
}
