import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  FolderSync,
  GitCompareArrows,
  Loader2,
  Play,
  SquareTerminal,
  Unplug,
} from 'lucide-react';

import { Button, IconButton } from '../../components/Button';
import { useFiles, viewOf } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import type { SftpTab } from '../workspace/layout';
import { specLabel } from '../workspace/titles';
import { CompareDialog } from './CompareDialog';
import { FilePanel, PanelHint } from './FilePanel';
import { connectSftp, hostPaneOf, liveSessionsOf } from './openSftp';
import { useOsDropUpload } from './osDrop';
import { TransferList } from './TransferList';

const MIN_SPLIT = 0.2;
const SPLIT_KEY = 'jafari-terminal.sftp.split';

function readSplit(): number {
  try {
    const v = Number(localStorage.getItem(SPLIT_KEY));
    return v >= MIN_SPLIT && v <= 1 - MIN_SPLIT ? v : 0.5;
  } catch {
    return 0.5;
  }
}

function saveSplit(v: number) {
  try {
    localStorage.setItem(SPLIT_KEY, String(v));
  } catch {
    // Storage unavailable: the split resets next time.
  }
}

const clampSplit = (v: number) => Math.min(1 - MIN_SPLIT, Math.max(MIN_SPLIT, v));

/**
 * An SFTP tab: the local and the remote panel side by side, the transfer queue
 * below. Mounted only while the tab is shown, so the channel opens lazily —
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
  const [split, setSplit] = useState(readSplit);
  const [comparing, setComparing] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);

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
    <PanelHint icon={<Loader2 size={20} className="animate-spin" />} title="Открытие SFTP…" />
  ) : view.error ? (
    <PanelHint
      icon={<AlertTriangle size={20} />}
      title="Не удалось открыть SFTP"
      text={view.error}
      action={
        <Button
          icon={<FolderSync size={16} />}
          onClick={() => tab.sessionId && void useFiles.getState().open(tab.id, tab.sessionId)}
        >
          Повторить
        </Button>
      }
    />
  ) : session && !connected ? (
    <PanelHint
      icon={<Loader2 size={20} className="animate-spin" />}
      title="Ожидание SSH-подключения…"
      text="Если сервер спрашивает пароль или ключ хоста — ответьте во вкладке терминала."
      action={
        hostId && (
          <Button icon={<SquareTerminal size={16} />} onClick={showTerminal}>
            Показать терминал
          </Button>
        )
      }
    />
  ) : session ? (
    <PanelHint icon={<Loader2 size={20} className="animate-spin" />} title="Открытие SFTP…" />
  ) : (
    <PanelHint
      icon={<Unplug size={20} />}
      title={`Нет подключения к «${server}»`}
      text="SFTP работает поверх SSH-сессии: подключитесь — вход пройдёт во вкладке терминала."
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

  const dragSplit = (e: React.PointerEvent<HTMLDivElement>) => {
    const row = rowRef.current;
    if (!row) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const box = row.getBoundingClientRect();
    let last = split;
    const move = (ev: PointerEvent) => {
      last = clampSplit((ev.clientX - box.left) / box.width);
      setSplit(last);
    };
    const up = () => {
      saveSplit(last);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const nudgeSplit = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowLeft' ? -0.05 : e.key === 'ArrowRight' ? 0.05 : 0;
    const next = e.key === 'Home' ? MIN_SPLIT : e.key === 'End' ? 1 - MIN_SPLIT : split + step;
    if (next === split) return;
    e.preventDefault();
    const v = clampSplit(next);
    setSplit(v);
    saveSplit(v);
  };

  return (
    <div data-sftp-tab={tab.id} className="flex h-full min-h-0 flex-col bg-background">
      {(view.disconnected || sshDown) && (
        <div
          role="status"
          className="flex h-(--bar-height) shrink-0 items-center gap-2 border-b border-warning/40 bg-warning/10 px-3 text-sm"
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
      <div ref={rowRef} className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0" style={{ flex: `${split} 1 0` }}>
          <FilePanel tabId={tab.id} side="local" title="Этот компьютер" />
        </div>
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Граница панелей"
          aria-valuemin={MIN_SPLIT * 100}
          aria-valuemax={(1 - MIN_SPLIT) * 100}
          aria-valuenow={Math.round(split * 100)}
          className="w-1 shrink-0 cursor-col-resize bg-border hover:bg-primary focus-visible:bg-primary focus-visible:outline-none"
          onPointerDown={dragSplit}
          onKeyDown={nudgeSplit}
          onDoubleClick={() => {
            setSplit(0.5);
            saveSplit(0.5);
          }}
        />
        <div className="flex min-h-0 min-w-0" style={{ flex: `${1 - split} 1 0` }}>
          <FilePanel
            tabId={tab.id}
            side="remote"
            title={`Сервер «${server}»`}
            disabled={!view.browser}
            placeholder={placeholder}
            headerExtra={
              <IconButton
                label="Сравнить и синхронизировать папки"
                icon={<GitCompareArrows size={16} />}
                disabled={!view.browser || !view.local.path || !view.remote.path}
                onClick={() => setComparing(true)}
              />
            }
          />
        </div>
      </div>
      <TransferList browserId={view.browser?.id} />
      <CompareDialog open={comparing} tabId={tab.id} onClose={() => setComparing(false)} />
    </div>
  );
}
