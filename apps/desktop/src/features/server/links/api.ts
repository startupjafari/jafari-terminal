import { call } from '../../../ipc/api';

/** Links that need the core (ADR-0030). */
export const linksApi = {
  /** Types `cd -- '<path>'` into the session's shell. */
  terminalCd: (sessionId: string, path: string) =>
    call<void>('server_terminal_cd', { sessionId, path }),
};
