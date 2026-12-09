import { useState } from 'react';
import { FileCode2, FolderOpen, GitCompareArrows, SquareTerminal, X } from 'lucide-react';

import { Button, IconButton } from '../../components/Button';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { Input } from '../../shared/ui/input';
import { ControlSizeProvider } from '../../shared/ui/control-size-context';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import type { ToolbarAction } from '../../shared/ui/toolbar';
import { useLayout } from '../../stores/layout';
import { confirmDiscard, EditorDoc } from '../files/editor/TextEditor';
import { FLAT } from '../files/panelHead';
import { docKey, docsOf, useServerEditor, type EditTarget } from '../files/editor/store';
import { specLabel } from '../workspace/titles';
import { useServerFiles } from './files';
import type { SectionViewProps } from './sections';
// ── s7a: links ──
import { followLink, openTerminalHere, useLinkReason, type LinkTarget } from './links/links';
import { openRemoteFile, useIntent } from './links/links';
import { dirOf } from './links/model';
// ── end s7a ──

/**
 * The server's code editor (ТЗ §6, §13): files open as tabs, each keeps its
 * text and undo history while another is shown (hidden, not unmounted).
 * Saving is the core's (version check, owner and mode kept, links followed,
 * local backup first); a file changed on the server since it was opened is
 * never overwritten without the user's «Перезаписать».
 */
export default function EditorSection({ sessionId, tabId, compact }: SectionViewProps) {
  const docs = useServerEditor((s) => docsOf(s, sessionId));
  const store = useServerEditor.getState;
  // ── s7a: links ── a file (at a line) another section points at
  const where = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ? `Сервер «${specLabel(pane.spec)}»` : '';
  });
  useIntent(tabId, 'editor', (i) => void openRemoteFile(sessionId, i.path, where, i.line));
  // ── end s7a ──
  const reasonFiles = useLinkReason(sessionId, 'files');
  const reasonTerminal = useLinkReason(sessionId, 'terminal');
  const reasonGit = useLinkReason(sessionId, 'git');

  const close = async (doc: EditTarget) => {
    const key = docKey(doc);
    if (docsOf(store(), sessionId).dirty.includes(key) && !(await confirmDiscard(doc.name))) return;
    store().closeDoc(sessionId, key);
  };

  if (docs.docs.length === 0)
    return <NoFiles sessionId={sessionId} tabId={tabId} compact={!!compact} />;

  /** A link of the file's toolbar: greyed, with the reason, when it cannot open here. */
  const link = (
    id: string,
    target: LinkTarget,
    reason: ReturnType<typeof useLinkReason>,
    label: string,
    icon: React.ReactNode,
    go: () => unknown,
  ): ToolbarAction => ({
    id,
    label: reason ? t('links.unavailable', { label, reason: t(reason) }) : label,
    icon,
    iconOnly: true,
    disabled: reason !== null,
    onSelect: () => void go(),
    ...(target === 'files' ? { separatorBefore: true } : {}),
  });
  // ── s7a: links ── the open file's folder, a shell there, its Git changes
  const actionsFor = (doc: EditTarget): ToolbarAction[] =>
    doc.side !== 'remote'
      ? []
      : [
          link(
            'files',
            'files',
            reasonFiles,
            t('links.openInFiles'),
            <FolderOpen size={16} />,
            () =>
              followLink(tabId, sessionId, {
                section: 'files',
                path: dirOf(doc.path),
                select: doc.path,
              }),
          ),
          // Types `cd -- <folder>` into this server's shell: the label says so.
          link(
            'terminal',
            'terminal',
            reasonTerminal,
            t('ui3.terminal.editor.terminalCd', { dir: dirOf(doc.path) }),
            <SquareTerminal size={16} />,
            () => openTerminalHere(tabId, sessionId, dirOf(doc.path)),
          ),
          link('git', 'git', reasonGit, t('links.gitDiff'), <GitCompareArrows size={16} />, () =>
            followLink(tabId, sessionId, { section: 'git', view: 'diff', path: doc.path }),
          ),
        ];
  // ── end s7a ──

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* The open files: a bar of the section's toolbar height, tabs of the
          control height on its bottom edge, row-sized close buttons in them. */}
      <ControlSizeProvider size="sm">
        <div
          role="tablist"
          aria-label={t('editor.files')}
          className="flex h-(--h-toolbar) shrink-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden border-b border-border bg-sidebar px-(--pad-x)"
        >
          {docs.docs.map((doc) => {
            const key = docKey(doc);
            const selected = key === docs.active;
            const dirty = docs.dirty.includes(key);
            return (
              <div
                key={key}
                className={cn(
                  'group flex h-(--h-control) max-w-60 shrink-0 items-center gap-1 rounded-t-lg border border-b-0 pr-1 pl-3 text-body',
                  selected
                    ? cn('border-border text-foreground', compact ? 'bg-card' : 'bg-background')
                    : 'border-transparent text-muted-foreground hover:bg-accent',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  title={`${doc.where}: ${doc.path}`}
                  onClick={() => store().activate(sessionId, key)}
                  onAuxClick={(e) => e.button === 1 && void close(doc)}
                  className="flex min-w-0 items-center gap-1.5 outline-none focus-visible:underline"
                >
                  <span className="truncate">{doc.name}</span>
                  {dirty && (
                    <span
                      role="img"
                      aria-label={t('editor.unsaved')}
                      className="size-2 shrink-0 rounded-full bg-primary"
                    />
                  )}
                </button>
                <IconButton
                  label={`${t('editor.close')}: ${doc.name}`}
                  icon={<X size={14} />}
                  className={cn(!selected && 'opacity-60 group-hover:opacity-100')}
                  onClick={() => void close(doc)}
                />
              </div>
            );
          })}
        </div>
      </ControlSizeProvider>
      {/* The open file on a card with insets (ADR-0035 §8); the tabs above stay a bar. */}
      <Frame compact={!!compact}>
        {docs.docs.map((doc) => {
          const key = docKey(doc);
          return (
            <EditorDoc
              key={key}
              target={doc}
              active={key === docs.active}
              onDirty={(d) => store().setDirty(sessionId, key, d)}
              actions={actionsFor(doc)}
              flat={compact}
              onOpenDir={
                doc.side === 'remote' && reasonFiles === null
                  ? (dir) => followLink(tabId, sessionId, { section: 'files', path: dir })
                  : undefined
              }
            />
          );
        })}
      </Frame>
    </div>
  );
}

/**
 * Where the editor's cards go: insets around them (ADR-0035 §8); in the hybrid
 * column, which is a card itself, the column's own frame is enough.
 */
function Frame({ compact, children }: { compact: boolean; children: React.ReactNode }) {
  return compact ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
  ) : (
    <PanelLayout>{children}</PanelLayout>
  );
}

/** No file open: open one by path, or go to the files. */
function NoFiles({
  sessionId,
  tabId,
  compact,
}: {
  sessionId: string;
  tabId: string;
  compact: boolean;
}) {
  const { view } = useServerFiles(sessionId);
  const [path, setPath] = useState('');
  const spec = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ?? null;
  });
  const browserId = view.browser?.id ?? null;
  const valid = path.startsWith('/') && !path.endsWith('/');

  const open = () => {
    if (!valid || !browserId) return;
    const name = path.slice(path.lastIndexOf('/') + 1);
    useServerEditor.getState().openDoc(sessionId, {
      side: 'remote',
      browserId,
      path,
      name,
      where: spec ? `Сервер «${specLabel(spec)}»` : '',
    });
    setPath('');
  };

  return (
    <Frame compact={compact}>
      <Panel
        aria-label={t('editor.empty')}
        className={cn('flex-1', compact && FLAT)}
        bodyClassName="items-center justify-center overflow-auto p-6"
      >
        <EmptyState
          fill={false}
          icon={<FileCode2 />}
          title={t('editor.empty')}
          description={t('editor.emptyHint')}
          action={
            <Button
              icon={<FolderOpen size={16} />}
              onClick={() => useLayout.getState().setServerView(tabId, { section: 'files' })}
            >
              {t('editor.toFiles')}
            </Button>
          }
        />
        <form
          className="flex w-full max-w-lg items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            open();
          }}
        >
          <Input
            aria-label={t('editor.openPath')}
            placeholder="/etc/nginx/nginx.conf"
            value={path}
            onChange={(e) => setPath(e.target.value.trim())}
            className="font-mono"
          />
          <Button type="submit" variant="primary" disabled={!valid || !browserId}>
            {t('editor.open')}
          </Button>
        </form>
        <p className="mt-2 h-(--h-xs) text-caption text-muted-foreground" aria-live="polite">
          {!browserId
            ? t('files.opening')
            : path && !valid
              ? t('ui3.terminal.editor.absolute')
              : ''}
        </p>
      </Panel>
    </Frame>
  );
}
