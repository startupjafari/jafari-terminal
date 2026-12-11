import { useState } from 'react';
import {
  Bookmark,
  BookmarkMinus,
  BookmarkPlus,
  Folder,
  FolderLock,
  FolderOpen,
  FolderSync,
  GitCompareArrows,
} from 'lucide-react';

import { Button, IconButton } from '../../components/Button';
import { MenuButton, type MenuEntry } from '../../components/Menu';
import { openDirectory } from '../../ipc/dialog';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { useFiles } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { toast } from '../../stores/toasts';
import { CompareDialog } from '../files/CompareDialog';
import type { EditTarget } from '../files/editor/store';
import { FilePanel } from '../files/FilePanel';
import { FilesPanels } from '../files/FilesPanels';
import { useOsDropUpload } from '../files/osDrop';
import { FilesWorkArea } from '../files/TransferList';
import { useSftpBlocked } from '../team/gateway';
import { specLabel } from '../workspace/titles';
import { useBookmarks } from './bookmarks';
import { editInServer, useServerFiles } from './files';
import type { SectionViewProps } from './sections';
// ── st3b: archives ──
import { ArchiveMenu } from './system/ArchiveMenu';
// ── end st3b ──
// ── s7a: links ──
import { filesLinks } from './links/filesMenu';
import { useIntent, usePending } from './links/links';
import { dirOf } from './links/model';
import { api } from '../../ipc/api';

/**
 * A link may name a file as `path` (`ls -l FILE` in the terminal): then its
 * folder opens with the file under the cursor. One listing of the parent
 * tells which it is; if that fails, the path is opened as a folder.
 */
async function resolveTarget(
  browserId: string,
  want: { path: string; select?: string },
): Promise<{ path: string; select?: string }> {
  if (want.select || want.path === '/') return want;
  const parent = dirOf(want.path);
  try {
    const entries = await api.sftpList(browserId, parent);
    const hit = entries.find((e) => e.path === want.path);
    if (hit && (hit.kind === 'file' || hit.kind === 'other'))
      return { path: parent, select: want.path };
  } catch {
    // The folder itself is tried next; its error shows in the panel.
  }
  return want;
}
// ── end s7a ──

/**
 * The server's files (ТЗ §5): this computer and the server side by side with
 * the transfer queue, over the tab's own SSH session. In the hybrid layout
 * (narrow, beside the terminal) only the server's panel is shown and
 * downloads go to the folder named at the bottom.
 */
export default function FilesSection(props: SectionViewProps) {
  // Through the team's gateway without the right to move files: SFTP is not even
  // tried (the core would answer `team.sftp_not_allowed`), the reason is shown.
  const blocked = useSftpBlocked(props.sessionId);
  if (blocked)
    return (
      <EmptyState
        icon={<FolderLock />}
        title={t('team.gateway.noFiles.title')}
        description={t('team.error.sftp_not_allowed')}
      />
    );
  return <ServerFiles {...props} />;
}

function ServerFiles({ sessionId, tabId, compact }: SectionViewProps) {
  const { viewId, view, connected } = useServerFiles(sessionId);
  const spec = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ?? null;
  });
  const server = spec ? specLabel(spec) : '';
  const profileId = spec?.type === 'ssh' ? spec.profileId : null;
  const [comparing, setComparing] = useState(false);
  useOsDropUpload(viewId);

  const onEdit = (target: EditTarget) => editInServer(tabId, sessionId, target);

  // ── s7a: links ── a folder (and a file in it) another section points at
  const go = usePending<string, { path: string; select?: string }>(
    view.browser && connected ? [view.browser.id] : null,
    () => true,
    (browserId, want) =>
      void resolveTarget(browserId, want).then((to) =>
        useFiles
          .getState()
          .navigate(viewId, 'remote', to.path)
          .then(() => {
            if (to.select) {
              useFiles.getState().setPanel(viewId, 'remote', {
                cursor: to.select,
                selected: [to.select],
              });
            }
          }),
      ),
  );
  useIntent(tabId, 'files', (i) => {
    const path = i.path ?? (i.select ? dirOf(i.select) : null);
    if (path) go({ path, select: i.select });
  });
  // ── end s7a ──

  const placeholder = view.error ? (
    <ErrorState
      title={t('files.openFailed')}
      message={view.error}
      actions={
        <Button
          icon={<FolderSync size={16} />}
          onClick={() => void useFiles.getState().open(viewId, sessionId)}
        >
          {t('caps.retry')}
        </Button>
      }
    />
  ) : undefined;

  const lost = view.disconnected && connected && (
    <div
      role="status"
      className="flex h-(--h-toolbar) shrink-0 items-center gap-2 border-b border-warning/40 bg-warning/10 px-(--pad-x) text-body"
    >
      <span className="min-w-0 flex-1">{t('files.lost')}</span>
      <Button
        icon={<FolderSync size={16} />}
        onClick={() => void useFiles.getState().reopen(viewId)}
      >
        {t('files.reopen')}
      </Button>
    </div>
  );

  const remote = (
    <FilePanel
      tabId={viewId}
      side="remote"
      title={t('ui3.terminal.files.server', { name: server })}
      compact={compact}
      disabled={!view.browser || !connected}
      loading={connected && !view.browser && !view.error}
      placeholder={placeholder}
      // The narrow panel downloads into a folder named in its status line.
      footerExtra={compact ? <DownloadFolder viewId={viewId} path={view.local.path} /> : undefined}
      onEdit={onEdit}
      // ── s7a: links ──
      extraMenu={(target) => filesLinks(tabId, sessionId, target)}
      // ── end s7a ──
      headerExtra={
        <>
          {profileId && (
            <Bookmarks
              profileId={profileId}
              viewId={viewId}
              path={view.remote.path}
              disabled={!view.browser}
            />
          )}
          {/* ── st3b: archives ── */}
          <ArchiveMenu sessionId={sessionId} viewId={viewId} />
          {/* ── end st3b ── */}
        </>
      }
      extraActions={
        compact
          ? undefined
          : [
              {
                id: 'compare',
                label: t('files.compare'),
                icon: <GitCompareArrows size={16} />,
                iconOnly: true,
                disabled: !view.browser || !view.local.path || !view.remote.path,
                onSelect: () => setComparing(true),
              },
            ]
      }
    />
  );

  if (compact) {
    return (
      <div data-sftp-tab={viewId} className="flex h-full min-h-0 flex-col">
        {lost}
        <div className="flex min-h-0 flex-1">{remote}</div>
      </div>
    );
  }

  return (
    <div data-sftp-tab={viewId} className="flex h-full min-h-0 flex-col bg-background">
      {lost}
      {/* Cards with insets (ADR-0035 §8): the two panels, the queue under them. */}
      <FilesWorkArea browserId={view.browser?.id}>
        <FilesPanels id="server-files-panels">
          <FilePanel
            tabId={viewId}
            side="local"
            title={t('ui3.terminal.files.local')}
            onEdit={onEdit}
          />
          {remote}
        </FilesPanels>
      </FilesWorkArea>
      <CompareDialog open={comparing} tabId={viewId} onClose={() => setComparing(false)} />
    </div>
  );
}

/** Where downloads from the narrow panel go, and a way to change it (in its status line). */
function DownloadFolder({ viewId, path }: { viewId: string; path: string }) {
  const choose = async () => {
    try {
      const dir = await openDirectory({
        title: t('files.downloadTo'),
        defaultPath: path || undefined,
      });
      if (dir) await useFiles.getState().navigate(viewId, 'local', dir);
    } catch (e) {
      toast.error(describeError(e));
    }
  };
  return (
    <span className="-mr-2 flex min-w-0 flex-1 items-center justify-end gap-1">
      <span className="min-w-0 truncate" title={path}>
        {t('files.downloadTo')}: {path || '—'}
      </span>
      {/* A control of the status line: the row size. */}
      <ControlSizeProvider size="sm">
        <IconButton
          label={t('files.chooseDownload')}
          icon={<FolderOpen size={16} />}
          onClick={() => void choose()}
        />
      </ControlSizeProvider>
    </span>
  );
}

/** Folder bookmarks of this server: go to one, add or drop the current folder. */
function Bookmarks({
  profileId,
  viewId,
  path,
  disabled,
}: {
  profileId: string;
  viewId: string;
  path: string;
  disabled: boolean;
}) {
  const list = useBookmarks((s) => s.byProfile[profileId]);
  const marked = !!path && !!list?.includes(path);
  const items = (): MenuEntry[] => [
    ...(list ?? []).map((p) => ({
      label: p,
      icon: <Folder size={16} />,
      onSelect: () => void useFiles.getState().navigate(viewId, 'remote', p),
    })),
    ...(list?.length ? (['separator'] as const) : [{ heading: t('files.noBookmarks') }]),
    {
      label: marked ? t('files.unbookmark') : t('files.bookmark'),
      icon: marked ? <BookmarkMinus size={16} /> : <BookmarkPlus size={16} />,
      disabled: !path,
      onSelect: () => useBookmarks.getState().toggle(profileId, path),
    },
  ];
  if (disabled) return null;
  return (
    <MenuButton
      label={t('files.bookmarks')}
      items={items}
      align="right"
      className="grid size-(--h-control) shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <Bookmark
        size={16}
        aria-hidden
        className={marked ? 'fill-current text-primary' : undefined}
      />
    </MenuButton>
  );
}
