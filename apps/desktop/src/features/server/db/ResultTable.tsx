import { useMemo } from 'react';
import { Copy, Download } from 'lucide-react';
import type { DbResultSet } from '@jafari-terminal/shared-types';

import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { api } from '../../../ipc/api';
import { saveFile } from '../../../ipc/dialog';
import { describeError } from '../../../ipc/errors';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { EmptyState } from '../../../shared/ui/empty-state';
import { t } from '../../../shared/i18n';
import { toast } from '../../../stores/toasts';

type Row = { i: number; cells: (string | null)[] };

/** Characters of a cell drawn in the grid (the tooltip has more). */
const CELL_CHARS = 300;

function csvCell(v: string | null): string {
  if (v === null) return '';
  return /[",\n\r;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(rs: DbResultSet): string {
  const lines = [rs.columns.map(csvCell).join(',')];
  for (const r of rs.rows) lines.push(r.map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function toJson(rs: DbResultSet): string {
  const objs = rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, r[i] ?? null])));
  return `${JSON.stringify(objs, null, 2)}\n`;
}

async function exportTo(rs: DbResultSet, kind: 'csv' | 'json', name: string) {
  const path = await saveFile({
    title: t('db.export'),
    defaultPath: `${name}.${kind}`,
    filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
  });
  if (!path) return;
  try {
    await api.filesWriteText('local', null, path, kind === 'csv' ? toCsv(rs) : toJson(rs), null);
    toast.success(t('db.exported', { n: rs.rows.length }));
  } catch (e) {
    toast.error(describeError(e));
  }
}

/**
 * A result set (ТЗ §21 «Просмотр данных», «Экспорт результатов»): a
 * virtualized grid (only the visible rows are drawn), NULL shown as such,
 * long values cut with the full text in the tooltip; export to CSV / JSON
 * and copy as TSV.
 */
export function ResultTable({
  rs,
  label,
  tableId,
  exportName = 'result',
}: {
  rs: DbResultSet;
  label: string;
  tableId?: string;
  exportName?: string;
}) {
  const rows = useMemo<Row[]>(() => rs.rows.map((cells, i) => ({ i, cells })), [rs]);
  const key = rs.columns.join('\u0001');
  const columns = useMemo<DataTableColumn<Row>[]>(
    () =>
      rs.columns.map((c, ci) => ({
        id: `c${ci}`,
        header: c || '?column?',
        width: Math.min(320, Math.max(80, c.length * 9 + 24)),
        cell: (r: Row) => {
          const v = r.cells[ci];
          if (v === null || v === undefined) {
            return <span className="text-muted-foreground italic">NULL</span>;
          }
          return v.length > CELL_CHARS ? `${v.slice(0, CELL_CHARS)}…` : v;
        },
        cellTitle: (r: Row) => r.cells[ci]?.slice(0, 2000) ?? undefined,
        sortValue: (r: Row) => {
          const v = r.cells[ci];
          if (v === null || v === undefined) return '';
          const n = Number(v);
          return v.trim() !== '' && Number.isFinite(n) ? n : v;
        },
        selectable: true,
      })),
    // Columns change only with the result's header.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );

  const copy = () => {
    const text = [rs.columns, ...rs.rows.map((r) => r.map((v) => v ?? ''))]
      .map((r) => r.map((v) => v.replace(/[\t\n\r]/g, ' ')).join('\t'))
      .join('\n');
    navigator.clipboard
      .writeText(text)
      .then(() => toast.success(t('db.copied', { n: rs.rows.length })))
      .catch((e: unknown) => toast.error(describeError(e)));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* A row-height strip: its buttons are row-sized. */}
      <ControlSizeProvider size="sm">
        <div className="flex h-(--h-md) shrink-0 items-center gap-2 px-(--pad-x) text-caption text-muted-foreground">
          <span>
            {rs.truncated
              ? t('db.rowsShownOf', { shown: rs.rows.length, total: rs.rowCount })
              : t('db.rows', { n: rs.rowCount })}
          </span>
          <span className="ml-auto flex items-center gap-0.5">
            <IconButton
              label={t('db.copyTsv')}
              icon={<Copy className="size-(--icon)" />}
              onClick={copy}
              disabled={rs.rows.length === 0}
            />
            <IconButton
              label={t('db.exportCsv')}
              icon={<Download className="size-(--icon)" />}
              onClick={() => void exportTo(rs, 'csv', exportName)}
              disabled={rs.rows.length === 0}
            />
            <IconButton
              label={t('db.exportJson')}
              icon={<span className="text-caption font-semibold">JSON</span>}
              onClick={() => void exportTo(rs, 'json', exportName)}
              disabled={rs.rows.length === 0}
            />
          </span>
        </div>
      </ControlSizeProvider>
      <div className="min-h-0 flex-1">
        {rs.columns.length === 0 ? (
          <EmptyState title={t('db.noRows')} />
        ) : (
          <DataTable
            key={key}
            label={label}
            tableId={tableId}
            rows={rows}
            columns={columns}
            getRowId={(r) => String(r.i)}
            zebra
            empty={<EmptyState title={t('db.noRows')} />}
          />
        )}
      </div>
    </div>
  );
}
