import { useCallback, useMemo, useState } from 'react';
import { FileSearch, FolderOpen, RefreshCw } from 'lucide-react';
import type { CertCandidate, SudoChoice } from '@jafari-terminal/shared-types';

import { Button, IconButton, Spinner } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { formatSize } from '../../files/format';
import type { CertsCtx } from './context';
import { FileViewer } from './FileViewer';
import { KIND_LABEL, filterFiles, formatDate, isAbsPath } from './model';
import { certsApi } from './api';
import { useLoad } from './useLoad';
// ── s7a: links ──
import { LinkButton } from '../links/LinkButton';
import { dirOf } from '../links/model';
// ── end s7a ──

const BY_PATH = { column: 'path', direction: 'asc' } as const;

function fileColumns(): DataTableColumn<CertCandidate>[] {
  return [
    {
      id: 'path',
      header: t('certs.col.path'),
      width: 300,
      grow: true,
      selectable: true,
      className: 'font-mono text-xs',
      sortValue: (f) => f.path,
      cellTitle: (f) => f.path,
      cell: (f) => f.path,
    },
    {
      id: 'kind',
      header: t('certs.col.kind'),
      width: 120,
      sortValue: (f) => t(KIND_LABEL[f.kind]),
      cell: (f) => t(KIND_LABEL[f.kind]),
    },
    {
      id: 'size',
      header: t('certs.col.size'),
      width: 80,
      align: 'end',
      optional: true,
      sortValue: (f) => f.size,
      cell: (f) => formatSize(f.size),
    },
    {
      id: 'modified',
      header: t('certs.col.modified'),
      width: 140,
      optional: true,
      defaultHidden: true,
      descFirst: true,
      sortValue: (f) => f.modified,
      cell: (f) => formatDate(f.modified),
    },
  ];
}

/**
 * Certificate and key store files found in the usual places (scan), or any
 * path typed in; the chosen one opens on the right.
 */
export function FilesTab({
  ctx,
  compact,
  // ── s7a: links ──
  initialPath,
  // ── end s7a ──
}: {
  ctx: CertsCtx;
  compact?: boolean;
  // ── s7a: links ──
  /** A file a link opened the section with. */
  initialPath?: string;
  // ── end s7a ──
}) {
  const [query, setQuery] = useState('');
  const [typed, setTyped] = useState(initialPath ?? '');
  const [path, setPath] = useState<string | null>(initialPath ?? null);
  const [reloadKey, setReloadKey] = useState(0);
  const { sessionId, sudo } = ctx;
  const sudoKey = JSON.stringify(sudo);

  const fetchScan = useCallback(
    () => certsApi.scan(sessionId, JSON.parse(sudoKey) as SudoChoice),
    [sessionId, sudoKey],
  );
  const load = useLoad(fetchScan);
  const current = load.error ? undefined : load.data;
  const rows = useMemo(() => filterFiles(current?.files ?? [], query), [current, query]);
  const columns = useMemo(() => fileColumns(), []);

  const open = (p: string) => {
    setPath(p);
    setReloadKey((k) => k + 1);
  };

  return (
    <div className={`flex min-h-0 flex-1 gap-3 ${compact ? 'flex-col' : 'flex-row'}`}>
      <div
        className={`flex min-h-0 flex-col gap-2 ${compact ? 'h-72 shrink-0' : 'w-[42%] min-w-80'}`}
      >
        <div className="flex items-center gap-2">
          <Input
            size="sm"
            aria-label={t('certs.filter')}
            placeholder={t('certs.filter')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <IconButton
            label={t('certs.rescan')}
            icon={<RefreshCw size={16} />}
            busy={load.loading}
            onClick={load.reload}
          />
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (isAbsPath(typed.trim())) open(typed.trim());
          }}
        >
          <Input
            size="sm"
            aria-label={t('certs.openPath')}
            placeholder={t('certs.openPathPlaceholder')}
            className="font-mono"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <Button
            size="sm"
            type="submit"
            icon={<FolderOpen size={16} />}
            disabled={!isAbsPath(typed.trim())}
          >
            {t('certs.open')}
          </Button>
        </form>
        {current?.bundles.length ? (
          <div className="flex flex-wrap gap-1 text-caption">
            <span className="text-muted-foreground">{t('certs.bundles')}</span>
            {current.bundles.map((b) => (
              <button
                key={b}
                type="button"
                className="rounded-sm px-1 font-mono text-primary hover:underline"
                onClick={() => open(b)}
              >
                {b}
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-card ring-1 ring-border">
          {load.error ? (
            <EmptyState
              icon={<FileSearch size={24} />}
              title={t('certs.scanFailed')}
              description={load.error}
            />
          ) : !current ? (
            <p className="flex items-center gap-2 p-3 text-caption text-muted-foreground">
              <Spinner />
              {t('certs.scanning')}
            </p>
          ) : (
            <DataTable
              label={t('certs.files')}
              tableId="certs-files"
              rows={rows}
              columns={columns}
              getRowId={(f) => f.path}
              defaultSort={BY_PATH}
              selected={path ? [path] : []}
              focused={path}
              onSelectionChange={(_s, focus) => {
                if (focus && focus !== path) open(focus);
              }}
              typeahead={(f) => f.path.slice(f.path.lastIndexOf('/') + 1)}
              empty={
                <p className="p-3 text-caption text-muted-foreground">
                  {query ? t('certs.noMatch') : t('certs.noFiles')}
                </p>
              }
            />
          )}
        </div>
        {current?.truncated && (
          <p className="text-caption text-warning">{t('certs.scanTruncated')}</p>
        )}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {/* ── s7a: links ── the file in «Файлы» */}
        {path && ctx.tabId && (
          <div className="flex justify-end pb-2">
            <LinkButton
              tabId={ctx.tabId}
              sessionId={sessionId}
              label={t('links.openInFiles')}
              intent={{ section: 'files', path: dirOf(path), select: path }}
            />
          </div>
        )}
        {/* ── end s7a ── */}
        {path ? (
          <FileViewer key={`${reloadKey}:${path}`} ctx={ctx} path={path} />
        ) : (
          <EmptyState
            icon={<FileSearch size={24} />}
            title={t('certs.pickTitle')}
            description={t('certs.pickHint')}
          />
        )}
      </div>
    </div>
  );
}
