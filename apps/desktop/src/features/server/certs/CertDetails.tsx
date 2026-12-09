import type { ReactNode } from 'react';
import { Copy } from 'lucide-react';
import type { CertInfo } from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { ProgressBar } from '../../../shared/ui/usage-bar';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { toast } from '../../../stores/toasts';
import { VALIDITY_STATUS, elapsedShare } from './explain';
import { VALIDITY_LABEL, formatDate, keyDescription } from './model';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-caption break-words select-text">{children}</dd>
    </>
  );
}

/** The validity in words: state + days left (or since). */
export function validityText(cert: CertInfo): string {
  const state = t(VALIDITY_LABEL[cert.validity]);
  if (cert.validity === 'notYetValid') return state;
  if (cert.validity === 'expired')
    return `${state} · ${t('ui3.security.certs.daysAgo', { n: Math.abs(cert.daysLeft) })}`;
  return `${state} · ${t('certs.daysLeft', { n: cert.daysLeft })}`;
}

/** Validity as a status mark with words (the shape tells the state without colour). */
export function ValidityBadge({ cert }: { cert: CertInfo }) {
  return (
    <StatusIndicator status={VALIDITY_STATUS[cert.validity]} label={validityText(cert)} tone />
  );
}

const TONE = {
  valid: 'success',
  expiring: 'warning',
  expired: 'danger',
  notYetValid: 'primary',
} as const;

/** The validity period as a bar: how much of it is gone, the two dates at its ends. */
export function ValidityTimeline({ cert, now }: { cert: CertInfo; now?: number }) {
  // «Now» as of the parse (what `daysLeft` counts from): pure, and in step with the days shown.
  now ??= cert.notAfter - cert.daysLeft * 86_400_000;
  const share = elapsedShare(cert, now);
  const pct = share === null ? null : Math.round(share * 100);
  return (
    <div className="flex flex-col gap-1" aria-label={t('ui3.security.certs.period')}>
      <ProgressBar
        value={share ?? 0}
        tone={TONE[cert.validity]}
        label={t('ui3.security.certs.period')}
        valueText={
          pct === null ? '—' : t('ui3.security.certs.elapsed', { pct, left: validityText(cert) })
        }
      />
      <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground tabular-nums">
        <span>{formatDate(cert.notBefore)}</span>
        <span>{pct === null ? '—' : `${pct} %`}</span>
        <span>{formatDate(cert.notAfter)}</span>
      </div>
    </div>
  );
}

/** Copies a public value (a fingerprint) and says so. Row-sized: it sits in a line of text. */
function CopyButton({ value, label }: { value: string; label: string }) {
  return (
    <ControlSizeProvider size="sm">
      <IconButton
        label={label}
        icon={<Copy />}
        onClick={() => {
          void navigator.clipboard.writeText(value).then(
            () => toast.success(t('ui3.security.certs.copied')),
            () => toast.error(t('ui3.security.certs.copyFailed')),
          );
        }}
      />
    </ControlSizeProvider>
  );
}

/** What a chain check said about this certificate (unknown until one ran). */
export interface Verification {
  status: Status;
  text: string;
}

/**
 * Every field ТЗ §14/§29 lists, for one certificate: compact two-column rows,
 * the validity period as a bar, the SHA-256 fingerprint with a copy button,
 * the verification state.
 */
export function CertDetails({
  cert,
  gostAvailable,
  verification,
}: {
  cert: CertInfo;
  gostAvailable?: boolean;
  verification?: Verification;
}) {
  const verified = verification ?? {
    status: 'unknown' as const,
    text: t('ui3.security.certs.notVerified'),
  };
  return (
    <div className="flex flex-col gap-2" aria-label={t('certs.details')}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 truncate text-heading">{cert.commonName ?? cert.subject}</p>
        {cert.isCa && <Badge variant="info">{t('certs.ca')}</Badge>}
        {cert.selfIssued && <Badge variant="secondary">{t('certs.selfIssued')}</Badge>}
      </div>
      <ValidityBadge cert={cert} />
      <ValidityTimeline cert={cert} />
      {cert.gost && gostAvailable === false && (
        <p role="note" className="rounded-lg bg-warning/10 p-2 text-caption text-warning">
          {t('certs.gostNote')}
        </p>
      )}
      <dl className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-3 gap-y-1">
        <Row label={t('certs.field.subject')}>{cert.subject}</Row>
        <Row label={t('certs.field.issuer')}>{cert.issuer}</Row>
        <Row label={t('certs.field.cn')}>{cert.commonName ?? '—'}</Row>
        <Row label={t('certs.field.san')}>
          {cert.subjectAltNames.length ? (
            <span className="font-mono">{cert.subjectAltNames.join(', ')}</span>
          ) : (
            '—'
          )}
        </Row>
        <Row label={t('certs.field.serial')}>
          <span className="font-mono">{cert.serial}</span>
        </Row>
        <Row label={t('certs.field.signature')}>{cert.signatureAlgorithm}</Row>
        <Row label={t('certs.field.notBefore')}>{formatDate(cert.notBefore)}</Row>
        <Row label={t('certs.field.notAfter')}>{formatDate(cert.notAfter)}</Row>
        <Row label="SHA-256">
          <span className="flex items-start gap-1">
            <span className="min-w-0 flex-1 font-mono break-all">{cert.sha256}</span>
            <CopyButton value={cert.sha256} label={t('ui3.security.certs.copySha256')} />
          </span>
        </Row>
        <Row label="SHA-1">
          <span className="flex items-start gap-1">
            <span className="min-w-0 flex-1 font-mono break-all">{cert.sha1}</span>
            <CopyButton value={cert.sha1} label={t('ui4.net.copySha1')} />
          </span>
        </Row>
        <Row label={t('ui3.security.certs.verification')}>
          <StatusIndicator
            status={verified.status}
            label={verified.text}
            title={verified.text}
            tone
          />
        </Row>
        <Row label={t('certs.field.publicKey')}>{keyDescription(cert)}</Row>
        <Row label={t('certs.field.keyUsage')}>{cert.keyUsage.join(', ') || '—'}</Row>
        <Row label={t('certs.field.eku')}>{cert.extendedKeyUsage.join(', ') || '—'}</Row>
        <Row label={t('certs.field.version')}>v{cert.version}</Row>
      </dl>
    </div>
  );
}
