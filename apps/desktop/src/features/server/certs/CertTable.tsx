import { useMemo, type CSSProperties } from 'react';
import type { CertInfo } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { VALIDITY_STATUS } from './explain';
import { VALIDITY_LABEL, displayName, formatDate } from './model';

export interface CertRow {
  id: string;
  cert: CertInfo;
  /** Alias (key store) or chain role. */
  note?: string;
}

/** Certificates as a virtualized table (a CA bundle has ~150). */
export function CertTable({
  rows,
  selected,
  onSelect,
  label,
  noteHeader,
}: {
  rows: readonly CertRow[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  label: string;
  noteHeader?: string;
}) {
  const columns = useMemo<DataTableColumn<CertRow>[]>(() => {
    const cols: DataTableColumn<CertRow>[] = [];
    if (noteHeader)
      cols.push({
        id: 'note',
        header: noteHeader,
        width: 120,
        maxWidth: 200,
        sortValue: (r) => r.note ?? '',
        cell: (r) => r.note ?? '—',
      });
    cols.push(
      {
        id: 'cn',
        header: t('certs.col.cn'),
        width: 200,
        grow: true,
        maxWidth: 420,
        pinned: true,
        selectable: true,
        sortValue: (r) => displayName(r.cert),
        cellTitle: (r) => r.cert.subject,
        cell: (r) => displayName(r.cert),
      },
      {
        id: 'issuer',
        header: t('certs.col.issuer'),
        width: 180,
        grow: 0.5,
        maxWidth: 320,
        optional: true,
        sortValue: (r) => r.cert.issuerCommonName ?? r.cert.issuer,
        cellTitle: (r) => r.cert.issuer,
        cell: (r) => r.cert.issuerCommonName ?? r.cert.issuer,
      },
      {
        id: 'expires',
        header: t('certs.col.expires'),
        width: 140,
        descFirst: true,
        sortValue: (r) => r.cert.notAfter,
        cell: (r) => formatDate(r.cert.notAfter),
      },
      {
        id: 'left',
        header: t('certs.col.left'),
        width: 130,
        sortValue: (r) => r.cert.daysLeft,
        cellTitle: (r) => t(VALIDITY_LABEL[r.cert.validity]),
        cell: (r) => (
          <StatusIndicator
            status={VALIDITY_STATUS[r.cert.validity]}
            label={
              r.cert.validity === 'valid' || r.cert.validity === 'expiring'
                ? t('certs.daysLeft', { n: r.cert.daysLeft })
                : t(VALIDITY_LABEL[r.cert.validity])
            }
            tone
          />
        ),
      },
    );
    return cols;
  }, [noteHeader]);
  return (
    <DataTable
      label={label}
      rows={rows}
      columns={columns}
      getRowId={(r) => r.id}
      selected={selected ? [selected] : []}
      focused={selected}
      onSelectionChange={(_sel, focus) => onSelect(focus)}
      typeahead={(r) => displayName(r.cert)}
    />
  );
}

/**
 * The height of a short certificate table: the header plus up to `maxRows`
 * rows, from the density tokens (so it follows compact/comfortable and uiScale).
 */
export function fitTableHeight(rows: number, maxRows: number): CSSProperties {
  const n = Math.max(1, Math.min(rows, maxRows));
  return { height: `calc(var(--h-table-header) + ${n} * var(--table-row-height) + 2px)` };
}
