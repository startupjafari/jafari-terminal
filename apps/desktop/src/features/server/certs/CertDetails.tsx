import type { ReactNode } from 'react';
import type { CertInfo } from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { VALIDITY_LABEL, formatDate, keyDescription, validityTone } from './model';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-caption break-words select-text">{children}</dd>
    </>
  );
}

export function ValidityBadge({ cert }: { cert: CertInfo }) {
  return (
    <Badge variant={validityTone(cert.validity)}>
      {t(VALIDITY_LABEL[cert.validity])}
      {cert.validity !== 'notYetValid' && ` · ${t('certs.daysLeft', { n: cert.daysLeft })}`}
    </Badge>
  );
}

/**
 * Every field ТЗ §14 lists, for one certificate: compact two-column rows,
 * fingerprints and long names selectable for copying.
 */
export function CertDetails({ cert, gostAvailable }: { cert: CertInfo; gostAvailable?: boolean }) {
  return (
    <div className="flex flex-col gap-2" aria-label={t('certs.details')}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 truncate text-sm font-medium">{cert.commonName ?? cert.subject}</p>
        <ValidityBadge cert={cert} />
        {cert.isCa && <Badge variant="info">{t('certs.ca')}</Badge>}
        {cert.selfIssued && <Badge variant="secondary">{t('certs.selfIssued')}</Badge>}
      </div>
      {cert.gost && gostAvailable === false && (
        <p role="note" className="rounded-md bg-warning/10 p-2 text-caption text-warning">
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
        <Row label={t('certs.field.notBefore')}>{formatDate(cert.notBefore)}</Row>
        <Row label={t('certs.field.notAfter')}>{formatDate(cert.notAfter)}</Row>
        <Row label={t('certs.field.left')}>{t('certs.daysLeft', { n: cert.daysLeft })}</Row>
        <Row label="SHA-256">
          <span className="font-mono">{cert.sha256}</span>
        </Row>
        <Row label="SHA-1">
          <span className="font-mono">{cert.sha1}</span>
        </Row>
        <Row label={t('certs.field.signature')}>{cert.signatureAlgorithm}</Row>
        <Row label={t('certs.field.publicKey')}>{keyDescription(cert)}</Row>
        <Row label={t('certs.field.keyUsage')}>{cert.keyUsage.join(', ') || '—'}</Row>
        <Row label={t('certs.field.eku')}>{cert.extendedKeyUsage.join(', ') || '—'}</Row>
        <Row label={t('certs.field.version')}>v{cert.version}</Row>
      </dl>
    </div>
  );
}
