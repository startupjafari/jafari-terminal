import { useMemo, type ReactNode } from 'react';
import type { ProcessConnection, ProcessOpenFile } from '@jafari-terminal/shared-types';

import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';

/**
 * A process's open files and connections as virtualized tables (ТЗ §29
 * «виртуализация больших таблиц»): a busy server process holds thousands
 * of descriptors (the core stops at 5000); only the visible rows are drawn. Each table
 * fills the rest of its details panel edge to edge and scrolls itself (no second scroll).
 */

export function FdTable({ files }: { files: readonly ProcessOpenFile[] }) {
  const columns = useMemo<DataTableColumn<ProcessOpenFile>[]>(
    () => [
      {
        id: 'fd',
        header: t('perf.proc.fd'),
        width: 72,
        align: 'end',
        cell: (f) => f.fd,
        sortValue: (f) => f.fd,
      },
      {
        id: 'kind',
        header: t('perf.proc.kind'),
        width: 96,
        cell: (f) => t(`proc.fd.${f.kind}` as MessageKey),
        sortValue: (f) => f.kind,
      },
      {
        id: 'target',
        header: t('perf.proc.target'),
        width: 320,
        grow: true,
        className: 'font-mono',
        selectable: true,
        cell: (f) => f.target,
        cellTitle: (f) => f.target,
        sortValue: (f) => f.target,
      },
    ],
    [],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DataTable<ProcessOpenFile>
        className="min-h-0 flex-1"
        label={t('perf.proc.files')}
        tableId="proc.files"
        rows={files}
        columns={columns}
        getRowId={(f) => String(f.fd)}
      />
    </div>
  );
}

type ConnRow = ProcessConnection & { i: number };

export function ConnTable({
  connections,
  renderLocal,
}: {
  connections: readonly ProcessConnection[];
  /** How the local address is drawn (a link to its port: ADR-0030). */
  renderLocal?: (c: ProcessConnection) => ReactNode;
}) {
  const rows = useMemo(() => connections.map((c, i) => ({ ...c, i })), [connections]);
  const columns = useMemo<DataTableColumn<ConnRow>[]>(
    () => [
      {
        id: 'proto',
        header: t('proc.proto'),
        width: 72,
        cell: (c) => c.proto,
        sortValue: (c) => c.proto,
      },
      {
        id: 'local',
        header: t('proc.local'),
        width: 200,
        grow: true,
        className: 'font-mono',
        selectable: true,
        cell: (c) => (renderLocal ? renderLocal(c) : c.local),
        sortValue: (c) => c.local,
      },
      {
        id: 'remote',
        header: t('proc.remote'),
        width: 200,
        className: 'font-mono',
        selectable: true,
        cell: (c) => c.remote,
        sortValue: (c) => c.remote,
      },
      {
        id: 'state',
        header: t('proc.connState'),
        width: 112,
        cell: (c) => c.state,
        sortValue: (c) => c.state,
      },
    ],
    [renderLocal],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DataTable<ConnRow>
        className="min-h-0 flex-1"
        label={t('proc.tab.net')}
        tableId="proc.connections"
        rows={rows}
        columns={columns}
        getRowId={(c) => String(c.i)}
      />
    </div>
  );
}
