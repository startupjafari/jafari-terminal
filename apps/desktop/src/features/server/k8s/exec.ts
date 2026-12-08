import type {
  K8sExecRequest,
  K8sPortForwardRequest,
  K8sTarget,
  SessionState,
} from '@jafari-terminal/shared-types';

import { activeSessionId, useLayout } from '../../../stores/layout';
import { useSessions } from '../../../stores/sessions';
import { runConfirmed } from '../ConfirmOperation';
import { k8sApi } from './api';

const CONNECT_TIMEOUT_MS = 90_000;
const DEAD: readonly SessionState[] = ['error', 'disconnected', 'closing'];

/** Resolves once `sessionId` is connected; rejects if it fails or takes too long. */
export function whenConnected(sessionId: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = (): boolean => {
      const state = useSessions.getState().sessions[sessionId]?.state;
      if (state === 'connected') {
        resolve();
        return true;
      }
      if (state && DEAD.includes(state)) {
        reject(new Error('the new terminal did not connect'));
        return true;
      }
      return false;
    };
    if (check()) return;
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('the new terminal did not connect in time'));
    }, timeoutMs);
    const unsubscribe = useSessions.subscribe(() => {
      if (check()) {
        clearTimeout(timer);
        unsubscribe();
      }
    });
  });
}

/**
 * An interactive kubectl line in a terminal tab: confirmed like an action
 * (production), then a new terminal tab to the same server opens and the
 * core types the line into it — an interactive shell or a running
 * port-forward needs a real terminal, and the tab the user works in is left
 * alone. `send(null, confirmed)` only checks; `send(terminal, true)` types.
 * Returns false when the user declined.
 */
async function inNewTerminal(
  sessionId: string,
  send: (terminalId: string | null, confirmed: boolean) => Promise<string>,
): Promise<boolean> {
  const session = useSessions.getState().sessions[sessionId];
  if (session?.kind.type !== 'ssh') throw new Error('not an SSH session');
  const checked = await runConfirmed((confirmed) => send(null, confirmed));
  if (checked === null) return false;
  await useLayout.getState().newTab({ type: 'ssh', profileId: session.kind.profileId });
  const terminal = activeSessionId();
  if (!terminal || terminal === sessionId) throw new Error('the new terminal did not open');
  await whenConnected(terminal);
  await send(terminal, true);
  return true;
}

/** «Shell в контейнере» (ТЗ §19 Exec): `kubectl exec -it` in a new terminal tab. */
export function openContainerShell(
  sessionId: string,
  target: K8sTarget,
  request: K8sExecRequest,
): Promise<boolean> {
  return inNewTerminal(sessionId, (terminal, confirmed) =>
    k8sApi.exec(sessionId, terminal, target, request, confirmed),
  );
}

/**
 * «Проброс порта» (ТЗ §19 Port Forwarding): `kubectl port-forward` on the
 * server's loopback, running in a new terminal tab until stopped there.
 */
export function openPortForward(
  sessionId: string,
  target: K8sTarget,
  request: K8sPortForwardRequest,
): Promise<boolean> {
  return inNewTerminal(sessionId, (terminal, confirmed) =>
    k8sApi.portForward(sessionId, terminal, target, request, confirmed),
  );
}
