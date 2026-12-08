import { useCallback, useMemo, useState } from 'react';
import { FileSearch, FolderOpen, RefreshCw } from 'lucide-react';
import type { CertCandidate, SudoChoice } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { SearchInput } from '../../../shared/ui/search-input';
import { SplitPane } from '../../../shared/ui/split-pane';
import { Toolbar } from '../../../shared/ui/toolbar';
import { formatSize } from '../../files/format';
import type { CertsCtx } from './context';
import { FileViewer } from './FileViewer';
import { KIND_LABEL, formatDate, isAbsPath } from './model';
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
      width: 280,
      grow: true,
      maxWidth: 560,
      pinned: true,
      selectable: true,
      className: 'font-mono text-mono',
      sortValue: (f) => f.path,
      cellTitle: (f) => f.path,
      cell: (f) => f.path,
    },
    {
      id: 'kind',
      header: t('certs.col.kind'),
      width: 120,
      maxWidth: 200,
      sortValue: (f) => t(KIND_LABEL[f.kind]),
      filterValue: (f) => `${f.kind} ${t(KIND_LABEL[f.kind])}`,
      cell: (f) => t(KIND_LABEL[f.kind]),
    },
    {
      id: 'size',
      header: t('certs.col.size'),
      width: 80,
      align: 'end',
      optional: true,
      sortValue: (f) => f.size,
      filterValue: () => '',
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
      filterValue: () => '',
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
  const rows = current?.files ?? NO_FILES;
  const columns = useMemo(() => fileColumns(), []);

  const open = (p: string) => {
    setPath(p);
    setReloadKey((k) => k + 1);
  };

  const list = (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('certs.files')}>
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={t('certs.filter')}
          aria-label={t('certs.filter')}
          className="min-w-0 flex-1"
        />
        <IconButton
          label={t('certs.rescan')}
          icon={<RefreshCw />}
          busy={load.loading}
          onClick={load.reload}
        />
      </Toolbar>
      <form
        className="flex shrink-0 items-center gap-2 border-b border-border px-(--pad-x) py-2"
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
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-(--pad-x) py-1 text-caption">
          <span className="text-muted-foreground">{t('certs.bundles')}</span>
          {current.bundles.map((b) => (
            <Button
              key={b}
              size="sm"
              variant="ghost"
              className="font-mono text-primary"
              onClick={() => open(b)}
            >
              {b}
            </Button>
          ))}
        </div>
      ) : null}
      {load.error ? (
        <ErrorState
          title={t('certs.scanFailed')}
          details={load.error}
          onRetry={load.reload}
          retrying={load.loading}
        />
      ) : (
        <DataTable
          className="min-h-0 flex-1"
          label={t('certs.files')}
          tableId="certs-files"
          rows={rows}
          columns={columns}
          getRowId={(f) => f.path}
          defaultSort={BY_PATH}
          filterText={query}
          loading={!current || load.loading}
          selected={path ? [path] : []}
          focused={path}
          onSelectionChange={(_s, focus) => {
            if (focus && focus !== path) open(focus);
          }}
          typeahead={(f) => f.path.slice(f.path.lastIndexOf('/') + 1)}
          empty={
            <EmptyState
              icon={<FileSearch />}
              title={query ? t('certs.noMatch') : t('certs.noFiles')}
            />
          }
        />
      )}
      {current?.truncated && (
        <p className="shrink-0 px-(--pad-x) py-1 text-caption text-warning">
          {t('certs.scanTruncated')}
        </p>
      )}
    </div>
  );
  const viewer = (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3">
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
          icon={<FileSearch />}
          title={t('certs.pickTitle')}
          description={t('certs.pickHint')}
        />
      )}
    </div>
  );

  return (
    <SplitPane
      direction={compact ? 'vertical' : 'horizontal'}
      id={compact ? 'certs-files-v' : 'certs-files'}
      defaultSize={compact ? 288 : 440}
      minSize={compact ? 160 : 320}
      minOtherSize={compact ? 160 : 360}
      className="min-h-0 flex-1"
      firstClassName="flex flex-col"
      secondClassName="flex flex-col"
    >
      {list}
      {viewer}
    </SplitPane>
  );
}

const NO_FILES: CertCandidate[] = [];
