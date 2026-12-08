import { useEffect, useRef, useState } from 'react';
import { FolderSync, GitCompareArrows, Play, SquareTerminal, Unplug } from 'lucide-react';

import { Button } from '../../components/Button';
import { t } from '../../shared/i18n';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { LoadingState } from '../../shared/ui/loading-state';
import { PanelLayout } from '../../shared/ui/panel';
import { useFiles, viewOf } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import type { SftpTab } from '../workspace/layout';
import { specLabel } from '../workspace/titles';
import { CompareDialog } from './CompareDialog';
import { FilePanel } from './FilePanel';
import { FilesPanels } from './FilesPanels';
import { connectSftp, hostPaneOf, liveSessionsOf } from './openSftp';
import { useOsDropUpload } from './osDrop';
import { TransferList } from './TransferList';

/**
 * An SFTP tab: the local and the remote panel side by side, the transfer queue
 * below — each on its own card. Mounted only while the tab is shown, so the channel opens lazily —
 * over the tab's SSH session, or a live one to the same server once the tab
 * has none (restored tabs, a closed session).
 */
export function SftpTabView({ tab }: { tab: SftpTab }) {
  const view = useFiles((s) => viewOf(s, tab.id));
  const session = useSessions((s) => (tab.sessionId ? s.sessions[tab.sessionId] : undefined));
  // A live session to the server, for a tab that has none (primitive: stable selector).
  const liveId = useSessions((s) => liveSessionsOf(tab.profileId, s.sessions)[0]?.id ?? null);
  // The terminal pane running that session (its login prompts are there).
  const hostId = useLayout((s) => hostPaneOf(s.layout, tab.sessionId)?.id ?? null);
  const connected = session?.state === 'connected';
  const [comparing, setComparing] = useState(false);

  useEffect(() => {
    void useFiles.getState().initLocal(tab.id);
    void useFiles
      .getState()
      .loadTransfers()
      .catch(() => {});
  }, [tab.id]);

  // No session (restored, or it closed): ride on a live one to the same server.
  useEffect(() => {
    if ((!tab.sessionId || !session) && liveId) useLayout.getState().bindSftp(tab.id, liveId);
  }, [tab.id, tab.sessionId, session, liveId]);

  // Open the channel once the SSH session is up (not again after a failure:
  // the user retries).
  useEffect(() => {
    if (!tab.sessionId || !connected) return;
    const v = viewOf(useFiles.getState(), tab.id);
    if (v.sessionId === tab.sessionId && (v.browser || v.opening || v.error)) return;
    void useFiles.getState().open(tab.id, tab.sessionId);
  }, [tab.id, tab.sessionId, connected]);

  // The SSH session dropped and came back (a new connection): the old SFTP
  // channel died with it, so reopen it on the new one instead of waiting
  // for the next action to fail.
  const hasBrowser = !!view.browser;
  const hasSession = !!session;
  const wasDown = useRef(false);
  useEffect(() => {
    if (!hasBrowser || !hasSession) {
      wasDown.current = false;
      return;
    }
    if (!connected) {
      wasDown.current = true;
      return;
    }
    if (wasDown.current) {
      wasDown.current = false;
      void useFiles.getState().reopen(tab.id);
    }
  }, [tab.id, hasBrowser, hasSession, connected]);

  // Files dropped from the OS onto this tab's remote panel are uploaded.
  useOsDropUpload(tab.id);

  const server = specLabel({ type: 'ssh', profileId: tab.profileId });
  const sshDown = !!view.browser && !!session && !connected;
  const showTerminal = () => hostId && useLayout.getState().focusPane(hostId);

  const placeholder = view.opening ? (
    <LoadingState variant="block" label="Открытие SFTP…" />
  ) : view.error ? (
    <ErrorState
      title="Не удалось открыть SFTP"
      message={view.error}
      actions={
        <Button
          icon={<FolderSync size={16} />}
          onClick={() => tab.sessionId && void useFiles.getState().open(tab.id, tab.sessionId)}
        >
          Повторить
        </Button>
      }
    />
  ) : session && !connected ? (
    <EmptyState
      icon={<SquareTerminal />}
      title="Ожидание SSH-подключения…"
      description="Если сервер спрашивает пароль или ключ хоста — ответьте во вкладке терминала."
      action={
        hostId && (
          <Button icon={<SquareTerminal size={16} />} onClick={showTerminal}>
            Показать терминал
          </Button>
        )
      }
    />
  ) : session ? (
    <LoadingState variant="block" label="Открытие SFTP…" />
  ) : (
    <EmptyState
      icon={<Unplug />}
      title={`Нет подключения к «${server}»`}
      description="SFTP работает поверх SSH-сессии: подключитесь — вход пройдёт во вкладке терминала."
      action={
        <Button
          variant="primary"
          icon={<Play size={16} />}
          onClick={() => void connectSftp(tab.profileId, tab.id)}
        >
          Подключить
        </Button>
      }
    />
  );

  return (
    <div data-sftp-tab={tab.id} className="flex h-full min-h-0 flex-col bg-background">
      {(view.disconnected || sshDown) && (
        <div
          role="status"
          className="flex h-(--h-toolbar) shrink-0 items-center gap-2 border-b border-warning/40 bg-warning/10 px-(--pad-x) text-body"
        >
          <Unplug size={16} className="shrink-0 text-warning" />
          <span className="min-w-0 flex-1 truncate">
            {connected
              ? 'SFTP-соединение потеряно. SSH-сессия на месте — откройте SFTP заново.'
              : 'SFTP потеряно: SSH-сессия отключилась. После переподключения откройте SFTP заново.'}
          </span>
          <Button
            size="sm"
            icon={<FolderSync size={16} />}
            disabled={!connected}
            onClick={() => void useFiles.getState().reopen(tab.id)}
          >
            Переоткрыть
          </Button>
        </div>
      )}
      {/* Cards with insets (ADR-0035 §8): the two panels, the queue under them. */}
      <PanelLayout>
        <FilesPanels id="sftp-panels">
          <FilePanel tabId={tab.id} side="local" title={t('ui3.terminal.files.local')} />
          <FilePanel
            tabId={tab.id}
            side="remote"
            title={t('ui3.terminal.files.server', { name: server })}
            disabled={!view.browser}
            placeholder={placeholder}
            extraActions={[
              {
                id: 'compare',
                label: 'Сравнить и синхронизировать папки',
                icon: <GitCompareArrows size={16} />,
                iconOnly: true,
                disabled: !view.browser || !view.local.path || !view.remote.path,
                onSelect: () => setComparing(true),
              },
            ]}
          />
        </FilesPanels>
        <TransferList browserId={view.browser?.id} />
      </PanelLayout>
      <CompareDialog open={comparing} tabId={tab.id} onClose={() => setComparing(false)} />
    </div>
  );
}
