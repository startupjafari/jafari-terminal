import { useMemo } from 'react';
import type { CertInfo } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { VALIDITY_LABEL, displayName, formatDate, validityTone } from './model';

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
        width: 140,
        sortValue: (r) => r.note ?? '',
        cell: (r) => r.note ?? '—',
      });
    cols.push(
      {
        id: 'cn',
        header: t('certs.col.cn'),
        width: 220,
        grow: true,
        selectable: true,
        sortValue: (r) => displayName(r.cert),
        cellTitle: (r) => r.cert.subject,
        cell: (r) => displayName(r.cert),
      },
      {
        id: 'issuer',
        header: t('certs.col.issuer'),
        width: 180,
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
        width: 150,
        sortValue: (r) => r.cert.daysLeft,
        cell: (r) => (
          <Badge variant={validityTone(r.cert.validity)}>
            {r.cert.validity === 'valid' || r.cert.validity === 'expiring'
              ? t('certs.daysLeft', { n: r.cert.daysLeft })
              : t(VALIDITY_LABEL[r.cert.validity])}
          </Badge>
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
