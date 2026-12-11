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

/** A long badge in a narrow table column wraps instead of widening the column. */
const WRAPPING = 'h-auto min-h-6 max-w-full rounded-xl py-0.5 text-left whitespace-normal';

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
  // Two lines: what happened in words (with its badges), the kind of the contract
  // under it. A kind the console has no words for stays one mono line.
  const named = (words: React.ReactNode) => (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        {words}
        {unverifiedBadge}
      </span>
      <span className="font-mono text-xs leading-4 break-all text-muted-foreground">
        {record.kind}
      </span>
    </span>
  );
  if (isBypassLogin(record)) {
    return named(
      <Badge variant="destructive" className={WRAPPING} title={t('audit.kind.bypass.hint')}>
        {t('audit.kind.bypass')}
      </Badge>,
    );
  }
  if (isBreakGlass(record)) {
    // Emergency access is never routine: loud, and named in words.
    return named(
      <Badge
        variant="destructive"
        className={`${WRAPPING} border-destructive bg-destructive font-semibold text-white uppercase`}
        title={t('audit.breakGlass.hint')}
      >
        {hasMessage(labelKey) ? t(labelKey) : t('audit.breakGlass')}
      </Badge>,
    );
  }
  if (hasMessage(labelKey) || unverified) {
    // Who ended a grant early is part of what happened (TD-040).
    const via = revokedVia(record);
    return named(
      hasMessage(labelKey) && (
        <span className="font-medium">
          {t(labelKey)}
          {via && ` — ${t(`audit.via.${via}`)}`}
        </span>
      ),
    );
  }
  return <span className="font-mono text-mono break-all">{record.kind}</span>;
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
 * (`auditFacts`); nothing for the others. The JSON stays below it. Rows in the
 * `DetailsList layout="rows"` rhythm (caption 2 : value 3, hairlines between).
 */
export function AuditFacts({ record }: { record: Pick<AuditRecord, 'kind' | 'details'> }) {
  const facts = auditFacts(record);
  if (!facts.length) return null;
  return (
    <dl aria-label={t('audit.facts')} className="flex min-w-0 flex-col">
      {facts.map((fact) => (
        <div
          key={fact.id}
          className="grid min-h-11 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-4 border-b border-border py-2 last:border-b-0"
        >
          <dt className="text-sm text-muted-foreground">{t(`audit.fact.${fact.id}`)}</dt>
          <dd className="min-w-0 text-sm break-words">{factValue(fact)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A row of the audit table that must stand out: emergency access. */
export function auditRowClass(record: Pick<AuditRecord, 'kind'>): string | undefined {
  return isBreakGlass(record) ? 'bg-destructive/10' : undefined;
}

const DASH = <span className="text-subtle-foreground">—</span>;

/**
 * Columns shared by the Audit screen and «Recent security events». Five two-line
 * columns that fit 1024 px: time (+ the record number), what happened (+ its
 * kind), the source, who and where (member over server), the details preview.
 * `sortable`: the time column sorts on the server (the Audit screen's pages).
 */
export function auditColumns(
  options: { seq?: boolean; sortable?: boolean } = {},
): Column<AuditRecord>[] {
  return [
    {
      id: 'at',
      header: t('audit.col.at'),
      className: 'w-44 whitespace-nowrap',
      sortable: options.sortable,
      cell: (r) => (
        <span className="flex flex-col gap-0.5">
          <time dateTime={isoTime(r.at)} className="tabular-nums">
            {formatTime(r.at)}
          </time>
          {options.seq && (
            <span className="font-mono text-xs leading-4 text-muted-foreground">
              <span aria-hidden>#</span>
              <span>{r.seq}</span>
            </span>
          )}
        </span>
      ),
    },
    {
      id: 'kind',
      header: t('audit.col.kind'),
      cell: (r) => <AuditKind record={r} />,
    },
    {
      id: 'source',
      header: t('audit.col.source'),
      className: 'w-40',
      cell: (r) => <AuditSourceBadge source={r.source} />,
    },
    {
      id: 'who',
      header: t('audit.col.who'),
      className: 'w-48',
      cell: (r) => {
        const server = r.serverName && (
          <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            {r.environment && <EnvBadge env={r.environment} />}
            {r.serverName}
          </span>
        );
        if (!r.memberLogin) return server || DASH;
        return (
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium">{r.memberLogin}</span>
            {server && <span className="text-xs leading-4 text-muted-foreground">{server}</span>}
          </span>
        );
      },
    },
    {
      id: 'details',
      header: t('audit.col.details'),
      className: 'w-[24%]',
      cell: (r) => (
        <span
          className="line-clamp-2 text-xs leading-4 break-words text-muted-foreground"
          title={detailsPreview(r.details)}
        >
          {detailsPreview(r.details)}
        </span>
      ),
    },
  ];
}
