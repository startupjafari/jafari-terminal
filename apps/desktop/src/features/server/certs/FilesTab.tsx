import { useCallback, useMemo, useState } from 'react';
import { FileSearch, FolderOpen, RefreshCw, X } from 'lucide-react';
import type { CertCandidate, SudoChoice } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { DetailsSplit } from '../../../shared/ui/details-split';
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

  const close = () => setPath(null);

  const list = (
    <Panel
      className="flex-1"
      title={t('certs.files')}
      description={current ? String(rows.length) : undefined}
      actions={
        <IconButton
          label={t('certs.rescan')}
          icon={<RefreshCw />}
          busy={load.loading}
          onClick={load.reload}
        />
      }
      toolbar={
        <>
          <Toolbar label={t('certs.files')} bordered={false}>
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder={t('certs.filter')}
              aria-label={t('certs.filter')}
              className="w-56 min-w-32 shrink"
            />
            <form
              className="flex min-w-0 flex-1 items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (isAbsPath(typed.trim())) open(typed.trim());
              }}
            >
              <Input
                aria-label={t('certs.openPath')}
                placeholder={t('certs.openPathPlaceholder')}
                className="min-w-0 flex-1 font-mono"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
              <Button
                type="submit"
                icon={<FolderOpen size={16} />}
                disabled={!isAbsPath(typed.trim())}
              >
                {t('certs.open')}
              </Button>
            </form>
          </Toolbar>
          {current?.bundles.length ? (
            // A strip of row-sized links (UI v4: controls in a list strip are --h-control-row).
            <ControlSizeProvider size="sm">
              <div className="flex flex-wrap items-center gap-1 border-t border-border px-(--pad-x) py-1 text-caption">
                <span className="text-muted-foreground">{t('certs.bundles')}</span>
                {current.bundles.map((b) => (
                  <Button
                    key={b}
                    variant="ghost"
                    className="max-w-full min-w-0 font-mono text-primary"
                    title={b}
                    onClick={() => open(b)}
                  >
                    <span className="truncate">{b}</span>
                  </Button>
                ))}
              </div>
            </ControlSizeProvider>
          ) : null}
        </>
      }
      footer={
        current?.truncated ? (
          <span className="text-warning">{t('certs.scanTruncated')}</span>
        ) : undefined
      }
    >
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
          onSelectionChange={(sel, focus) => {
            // The viewer follows the selection: none selected — no viewer.
            if (sel.length === 0) close();
            else if (focus && focus !== path) open(focus);
          }}
          typeahead={(f) => f.path.slice(f.path.lastIndexOf('/') + 1)}
          empty={
            query ? (
              <EmptyState
                icon={<FileSearch />}
                title={t('certs.noMatch')}
                action={
                  <Button variant="secondary" onClick={() => setQuery('')}>
                    {t('ui4.net.resetFilter')}
                  </Button>
                }
              />
            ) : (
              <EmptyState icon={<FileSearch />} title={t('certs.noFiles')} />
            )
          }
        />
      )}
    </Panel>
  );

  // The file's details: only while a file is chosen (no «pick a file» pane).
  const viewer = path ? (
    <Panel
      className="flex-1"
      aria-label={t('certs.details')}
      title={
        <span className="font-mono select-text" title={path}>
          {baseName(path)}
        </span>
      }
      description={
        <span className="font-mono" title={dirOf(path)}>
          {dirOf(path)}
        </span>
      }
      actions={
        <>
          {/* ── s7a: links ── the file in «Файлы» */}
          {ctx.tabId && (
            <LinkButton
              tabId={ctx.tabId}
              sessionId={sessionId}
              label={t('links.openInFiles')}
              intent={{ section: 'files', path: dirOf(path), select: path }}
            />
          )}
          {/* ── end s7a ── */}
          <IconButton label={t('sa.close')} icon={<X />} onClick={close} />
        </>
      }
      padded
      scroll
    >
      <FileViewer key={`${reloadKey}:${path}`} ctx={ctx} path={path} />
    </Panel>
  ) : null;

  // The split stays mounted (the list keeps its scroll and focus); the viewer
  // and its divider appear only while a file is chosen (ADR-0035 §8).
  return (
    <PanelLayout>
      <DetailsSplit
        primary="first"
        details={viewer}
        direction={compact ? 'vertical' : 'horizontal'}
        id={compact ? 'certs-files-v' : 'certs-files'}
        defaultSize={compact ? 288 : 440}
        minSize={compact ? 160 : 320}
        minOtherSize={compact ? 160 : 360}
      >
        {list}
      </DetailsSplit>
    </PanelLayout>
  );
}

/** `/etc/ssl/certs/web.pem` → `web.pem`. */
function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

const NO_FILES: CertCandidate[] = [];
