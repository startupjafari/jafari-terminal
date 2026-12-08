import type {
  ChangeOutcome,
  ChangeReview,
  FirewallBackend,
  FirewallChange,
  FirewallOverview,
  FirewallRules,
  ReachState,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Firewall Manager IPC (ТЗ §15): typed changes; the core plans the tool
 * commands, lints them against the SSH connection and applies them with an
 * automatic rollback.
 */
export const firewallApi = {
  overview: (sessionId: string) => call<FirewallOverview>('firewall_overview', { sessionId }),
  rules: (sessionId: string, backend: FirewallBackend, sudo: SudoChoice) =>
    call<FirewallRules>('firewall_rules', { sessionId, backend, sudo }),
  review: (sessionId: string, backend: FirewallBackend, change: FirewallChange, sudo: SudoChoice) =>
    call<ChangeReview>('firewall_review', { sessionId, backend, change, sudo }),
  apply: (
    sessionId: string,
    backend: FirewallBackend,
    change: FirewallChange,
    seconds: number,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<ChangeOutcome>('firewall_apply', {
      sessionId,
      backend,
      change,
      seconds,
      sudo,
      confirmed,
    }),
  confirm: (sessionId: string, token: string, sudo: SudoChoice) =>
    call<ChangeOutcome>('firewall_confirm', { sessionId, token, sudo }),
  rollback: (sessionId: string, token: string, sudo: SudoChoice) =>
    call<ChangeOutcome>('firewall_rollback', { sessionId, token, sudo }),
  probeSsh: (sessionId: string) => call<ReachState>('firewall_probe_ssh', { sessionId }),
  exportLocal: (text: string, path: string) => call<void>('firewall_export_local', { text, path }),
};
