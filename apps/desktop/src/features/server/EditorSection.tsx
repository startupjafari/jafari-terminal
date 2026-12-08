import { useState } from 'react';
import { FilePlus2, FolderOpen, X } from 'lucide-react';

import { Button } from '../../components/Button';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { Input } from '../../shared/ui/input';
import { useLayout } from '../../stores/layout';
import { confirmDiscard, EditorDoc } from '../files/editor/TextEditor';
import { docKey, docsOf, useServerEditor, type EditTarget } from '../files/editor/store';
import { specLabel } from '../workspace/titles';
import { useServerFiles } from './files';
import type { SectionViewProps } from './sections';
// ── s7a: links ──
import { GitCompareArrows, SquareTerminal } from 'lucide-react';
import { LinkButton } from './links/LinkButton';
import { openRemoteFile, useIntent } from './links/links';
import { dirOf } from './links/model';
// ── end s7a ──

/**
 * The server's code editor (ТЗ §6): files open as tabs, each keeps its text
 * and undo history while another is shown. Saving is the core's (version
 * check, owner and mode kept, links followed, local backup first).
 */
export default function EditorSection({ sessionId, tabId }: SectionViewProps) {
  const docs = useServerEditor((s) => docsOf(s, sessionId));
  const store = useServerEditor.getState;
  // ── s7a: links ── a file (at a line) another section points at
  const where = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ? `Сервер «${specLabel(pane.spec)}»` : '';
  });
  useIntent(tabId, 'editor', (i) => void openRemoteFile(sessionId, i.path, where, i.line));
  const activeDoc = docs.docs.find((d) => docKey(d) === docs.active);
  // ── end s7a ──

  const close = async (doc: EditTarget) => {
    const key = docKey(doc);
    if (docsOf(store(), sessionId).dirty.includes(key) && !(await confirmDiscard(doc.name))) return;
    store().closeDoc(sessionId, key);
  };

  if (docs.docs.length === 0) return <NoFiles sessionId={sessionId} tabId={tabId} />;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="tablist"
        aria-label={t('editor.files')}
        className="flex h-(--h-md) shrink-0 items-end gap-1 overflow-x-auto border-b border-border bg-sidebar px-2"
      >
        {docs.docs.map((doc) => {
          const key = docKey(doc);
          const selected = key === docs.active;
          const dirty = docs.dirty.includes(key);
          return (
            <div
              key={key}
              className={cn(
                'group flex h-(--h-sm) shrink-0 items-center gap-1 rounded-t-md border border-b-0 pr-1 pl-2 text-sm',
                selected
                  ? 'border-border bg-background text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-muted',
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                title={`${doc.where}: ${doc.path}`}
                onClick={() => store().activate(sessionId, key)}
                onAuxClick={(e) => e.button === 1 && void close(doc)}
                className="max-w-56 truncate outline-none focus-visible:underline"
              >
                {dirty && (
                  <span aria-label={t('editor.unsaved')} className="mr-1 text-primary">
                    ●
                  </span>
                )}
                {doc.name}
              </button>
              <button
                type="button"
                aria-label={`${t('editor.close')}: ${doc.name}`}
                onClick={() => void close(doc)}
                className="grid size-5 place-items-center rounded-sm opacity-60 hover:bg-accent hover:opacity-100"
              >
                <X size={14} />
              </button>
            </div>
          );
        })}
        {/* ── s7a: links ── the open file's folder, a shell there, its Git changes */}
        {activeDoc?.side === 'remote' && (
          <div className="ml-auto flex shrink-0 items-center gap-1 self-center">
            <LinkButton
              tabId={tabId}
              sessionId={sessionId}
              icon={<FolderOpen size={16} />}
              label={t('links.openInFiles')}
              intent={{ section: 'files', path: dirOf(activeDoc.path), select: activeDoc.path }}
            />
            <LinkButton
              tabId={tabId}
              sessionId={sessionId}
              icon={<SquareTerminal size={16} />}
              label={t('links.terminalHere')}
              dir={dirOf(activeDoc.path)}
            />
            <LinkButton
              tabId={tabId}
              sessionId={sessionId}
              icon={<GitCompareArrows size={16} />}
              label={t('links.gitDiff')}
              intent={{ section: 'git', view: 'diff', path: activeDoc.path }}
            />
          </div>
        )}
        {/* ── end s7a ── */}
      </div>
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {docs.docs.map((doc) => {
          const key = docKey(doc);
          return (
            <EditorDoc
              key={key}
              target={doc}
              active={key === docs.active}
              onDirty={(d) => store().setDirty(sessionId, key, d)}
            />
          );
        })}
      </div>
    </div>
  );
}

/** No file open: open one by path, or go to the files. */
function NoFiles({ sessionId, tabId }: { sessionId: string; tabId: string }) {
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
    <div className="flex h-full flex-col items-center justify-center gap-4 p-6">
      <EmptyState
        icon={<FilePlus2 size={24} />}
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
        <Button type="submit" disabled={!valid || !browserId}>
          {t('editor.open')}
        </Button>
      </form>
      {!browserId && <p className="text-xs text-muted-foreground">{t('files.opening')}</p>}
    </div>
  );
}
