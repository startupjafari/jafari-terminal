import type { AuditRecord } from '@jafari-terminal/shared-types/team';

import { t } from '../i18n';
import { detailsPreview, isBypassLogin } from '../lib/audit';
import { Badge } from '../ui/badge';
import { formatTime, isoTime } from '../lib/format';
import { AuditSourceBadge, EnvBadge } from './badges';
import type { Column } from './data-table';

/**
 * The kind of a record. A login that bypassed team certificates is named in
 * words and coloured as a danger, so it cannot be mistaken for `sshd.accepted`.
 */
export function AuditKind({ record }: { record: Pick<AuditRecord, 'kind'> }) {
  if (!isBypassLogin(record)) return <span className="font-mono text-mono">{record.kind}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge variant="destructive" title={t('audit.kind.bypass.hint')}>
        {t('audit.kind.bypass')}
      </Badge>
      <span className="font-mono text-mono text-muted-foreground">{record.kind}</span>
    </span>
  );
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
