import { House, Plus, SquareTerminal } from 'lucide-react';

import { Button } from '../../components/Button';
import { EmptyState } from '../../shared/ui/empty-state';
import { TextEditorHost } from '../files/editor/TextEditor';
import { SftpTabView } from '../files/SftpTab';
import { activeTab } from '../workspace/layout';
import { PaneTree } from '../workspace/PaneTree';
import { useLayout } from '../../stores/layout';
import { useUi } from '../../stores/ui';
import { PasteConfirm } from './PasteConfirm';
import { BroadcastBar } from '../broadcast/Broadcast';
import { SnippetsPane } from '../snippets/SnippetsPane';
import { ServerWorkspace } from '../server/ServerWorkspace';

/**
 * The active tab's panes or SFTP browser. The tab row is the shell's (above
 * every view); with no tab left the app shows Домой, so the empty state here
 * is only a fallback.
 */
export function TerminalView() {
  const layout = useLayout((s) => s.layout);
  const newTab = useLayout((s) => s.newTab);
  const tab = activeTab(layout);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <BroadcastBar />
      {/* The tab's content, with the snippets pane on its right (over it when narrow). */}
      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-h-0 min-w-0 flex-1">
          {!tab ? (
            <EmptyState
              className="h-full"
              icon={<SquareTerminal />}
              title="Нет открытых вкладок"
              actions={
                <>
                  <Button
                    variant="primary"
                    icon={<Plus size={16} />}
                    onClick={() => void newTab({ type: 'local', shellId: null })}
                  >
                    Открыть терминал
                  </Button>
                  <Button
                    icon={<House size={16} />}
                    onClick={() => useUi.getState().setView('home')}
                  >
                    Домой
                  </Button>
                </>
              }
            />
          ) : tab.kind === 'sftp' ? (
            <div role="tabpanel" aria-label="Файлы вкладки" className="absolute inset-0">
              <SftpTabView key={tab.id} tab={tab} />
            </div>
          ) : (
            <div role="tabpanel" aria-label="Панели вкладки" className="absolute inset-0">
              <ServerWorkspace tab={tab}>
                <PaneTree key={tab.id} tab={tab} />
              </ServerWorkspace>
            </div>
          )}
        </div>
        <SnippetsPane />
      </div>
      <PasteConfirm />
      <TextEditorHost />
    </div>
  );
}
