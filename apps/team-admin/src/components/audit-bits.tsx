import type { AuditRecord } from '@jafari-terminal/shared-types/team';

import { hasMessage, t } from '../i18n';
import {
  auditFacts,
  detailsPreview,
  isBreakGlass,
  isBypassLogin,
  isUnverified,
  revokedVia,
  type AuditFact,
} from '../lib/audit';
import { Badge } from '../ui/badge';
import { formatDuration, formatTime, isoTime } from '../lib/format';
import { AuditSourceBadge, EnvBadge } from './badges';
import type { Column } from './data-table';

/**
 * The kind of a record. A login that bypassed team certificates is named in
 * words and coloured as a danger, so it cannot be mistaken for `sshd.accepted`.
 */
export function AuditKind({ record }: { record: Pick<AuditRecord, 'kind' | 'details'> }) {
  const labelKey = `audit.kindLabel.${record.kind}`;
  const unverified = isUnverified(record);
  const unverifiedBadge = unverified && (
    <Badge variant="warning" title={t('audit.unverified.hint')}>
      {t('audit.unverified')}
    </Badge>
  );
  if (isBypassLogin(record)) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Badge variant="destructive" title={t('audit.kind.bypass.hint')}>
          {t('audit.kind.bypass')}
        </Badge>
        {unverifiedBadge}
        <span className="font-mono text-mono text-muted-foreground">{record.kind}</span>
      </span>
    );
  }
  if (isBreakGlass(record)) {
    // Emergency access is never routine: loud, and named in words.
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Badge
          variant="destructive"
          className="border-destructive bg-destructive font-semibold text-white uppercase"
          title={t('audit.breakGlass.hint')}
        >
          {hasMessage(labelKey) ? t(labelKey) : t('audit.breakGlass')}
        </Badge>
        {unverifiedBadge}
        <span className="font-mono text-mono text-muted-foreground">{record.kind}</span>
      </span>
    );
  }
  if (hasMessage(labelKey) || unverified) {
    // Who ended a grant early is part of what happened (TD-040).
    const via = revokedVia(record);
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        {hasMessage(labelKey) && (
          <span>
            {t(labelKey)}
            {via && ` — ${t(`audit.via.${via}`)}`}
          </span>
        )}
        {unverifiedBadge}
        <span className="font-mono text-mono text-muted-foreground">{record.kind}</span>
      </span>
    );
  }
  return <span className="font-mono text-mono">{record.kind}</span>;
}

function factValue(fact: AuditFact): React.ReactNode {
  switch (fact.format) {
    case 'time':
      return formatTime(Number(fact.value));
    case 'duration':
      return formatDuration(Number(fact.value));
    case 'message': {
      const key = String(fact.value);
      return hasMessage(key) ? t(key) : key;
    }
    case 'mono':
      return <span className="font-mono text-mono break-all">{fact.value}</span>;
    default:
      return fact.value;
  }
}

/**
 * The details of a record in words, for the kinds the console knows
 * (`auditFacts`); nothing for the others. The JSON stays below it.
 */
export function AuditFacts({ record }: { record: Pick<AuditRecord, 'kind' | 'details'> }) {
  const facts = auditFacts(record);
  if (!facts.length) return null;
  return (
    <dl
      aria-label={t('audit.facts')}
      className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-lg border border-border p-3"
    >
      {facts.map((fact) => (
        <div key={fact.id} className="contents">
          <dt className="text-caption text-muted-foreground">{t(`audit.fact.${fact.id}`)}</dt>
          <dd className="min-w-0 text-body break-words">{factValue(fact)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A row of the audit table that must stand out: emergency access. */
export function auditRowClass(record: Pick<AuditRecord, 'kind'>): string | undefined {
  return isBreakGlass(record) ? 'bg-destructive/10' : undefined;
}

/** Columns shared by the Audit screen and «Recent security events». */
export function auditColumns(options: { seq?: boolean } = {}): Column<AuditRecord>[] {
  const columns: Column<AuditRecord>[] = [];
  if (options.seq) {
    columns.push({
      id: 'seq',
      header: '#',
      className: 'w-16',
      cell: (r) => <span className="font-mono text-mono text-muted-foreground">{r.seq}</span>,
    });
  }
  columns.push(
    {
      id: 'at',
      header: t('audit.col.at'),
      className: 'whitespace-nowrap',
      cell: (r) => <time dateTime={isoTime(r.at)}>{formatTime(r.at)}</time>,
    },
    {
      id: 'source',
      header: t('audit.col.source'),
      cell: (r) => <AuditSourceBadge source={r.source} />,
    },
    {
      id: 'kind',
      header: t('audit.col.kind'),
      cell: (r) => <AuditKind record={r} />,
    },
    {
      id: 'member',
      header: t('audit.col.member'),
      cell: (r) => r.memberLogin ?? <span className="text-subtle-foreground">—</span>,
    },
    {
      id: 'server',
      header: t('audit.col.server'),
      cell: (r) =>
        r.serverName ? (
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            {r.environment && <EnvBadge env={r.environment} />}
            {r.serverName}
          </span>
        ) : (
          <span className="text-subtle-foreground">—</span>
        ),
    },
    {
      id: 'details',
      header: t('audit.col.details'),
      className: 'max-w-md',
      cell: (r) => (
        <span className="line-clamp-1 text-caption break-all text-muted-foreground">
          {detailsPreview(r.details)}
        </span>
      ),
    },
  );
  return columns;
}
