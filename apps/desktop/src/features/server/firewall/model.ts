import type {
  ChangeState,
  FirewallBackend,
  FirewallRule,
  FirewallRules,
  RiskReason,
  RuleAction,
  RuleDirection,
  RuleSpec,
  SshVerdict,
} from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';

export const BACKEND_LABEL: Record<FirewallBackend, string> = {
  ufw: 'ufw',
  firewalld: 'firewalld',
  nftables: 'nftables',
  iptables: 'iptables',
};

export const DIRECTION_KEY: Record<RuleDirection, MessageKey> = {
  in: 'fw.dir.in',
  out: 'fw.dir.out',
  forward: 'fw.dir.forward',
  other: 'fw.dir.other',
};

export const ACTION_KEY: Record<RuleAction, MessageKey> = {
  allow: 'fw.act.allow',
  deny: 'fw.act.deny',
  reject: 'fw.act.reject',
  limit: 'fw.act.limit',
  log: 'fw.act.log',
  jump: 'fw.act.jump',
  nat: 'fw.act.nat',
  other: 'fw.act.other',
};

export type Tone = 'success' | 'destructive' | 'warning' | 'secondary' | 'info';

export function actionTone(a: RuleAction): Tone {
  switch (a) {
    case 'allow':
      return 'success';
    case 'deny':
    case 'reject':
      return 'destructive';
    case 'limit':
      return 'warning';
    case 'nat':
    case 'jump':
      return 'info';
    default:
      return 'secondary';
  }
}

export const REASON_KEY: Record<RiskReason, MessageKey> = {
  blocksSsh: 'fw.reason.blocksSsh',
  touchesSsh: 'fw.reason.touchesSsh',
  sshUncertain: 'fw.reason.sshUncertain',
  alreadyBlocked: 'fw.reason.alreadyBlocked',
  noSshContext: 'fw.reason.noSshContext',
  disablesFirewall: 'fw.reason.disablesFirewall',
  managedByOther: 'fw.reason.managedByOther',
};

export const VERDICT_KEY: Record<SshVerdict, MessageKey> = {
  allowed: 'fw.verdict.allowed',
  blocked: 'fw.verdict.blocked',
  unknown: 'fw.verdict.unknown',
};

export const OUTCOME_KEY: Record<ChangeState, MessageKey> = {
  applied: 'fw.outcome.applied',
  failed: 'fw.outcome.failed',
  confirmed: 'fw.outcome.confirmed',
  rolledBack: 'fw.outcome.rolledBack',
  busy: 'fw.outcome.busy',
  stale: 'fw.outcome.stale',
  unknown: 'fw.outcome.unknown',
};

/** The rollback windows the editor offers (the core accepts 30–600 s). */
export const WINDOWS = [30, 60, 120, 300] as const;

/** Where a rule sits: chain (iptables, nftables) or zone (firewalld). */
export function placeOf(r: FirewallRule): string {
  if (r.zone) return r.zone;
  if (r.table && r.chain) return `${r.table} ${r.chain}`;
  return r.chain ?? '';
}

/** The editor's starting values for a new rule on `backend`. */
export function emptySpec(backend: FirewallBackend, rules: FirewallRules | null): RuleSpec {
  const firstIn = rules?.targets.find((x) => x.direction === 'in');
  return {
    direction: 'in',
    action: 'allow',
    protocol: 'tcp',
    ports: '',
    source: '',
    destination: '',
    interface: '',
    comment: '',
    target:
      backend === 'firewalld' ? (rules?.defaultZone ?? firstIn?.id ?? null) : (firstIn?.id ?? null),
    position: null,
  };
}

/** The editor's values for an existing rule (the core re-checks everything). */
export function specOf(r: FirewallRule, backend: FirewallBackend): RuleSpec {
  const target =
    backend === 'iptables'
      ? `${r.table ?? 'filter'}/${r.chain ?? ''}`
      : backend === 'nftables'
        ? r.id.split('/').slice(0, 3).join('/')
        : backend === 'firewalld'
          ? r.zone
          : null;
  return {
    direction: r.direction === 'out' ? 'out' : 'in',
    action: (['allow', 'deny', 'reject', 'limit'] as RuleAction[]).includes(r.action)
      ? r.action
      : 'allow',
    protocol: r.protocol === 'tcp' || r.protocol === 'udp' ? r.protocol : null,
    ports: r.ports ?? '',
    source: r.source ?? '',
    destination: r.destination ?? '',
    interface: r.interface ?? '',
    comment: r.comment ?? '',
    target,
    position: backend === 'firewalld' ? null : r.position,
  };
}

/** Empty strings become nulls (what the core expects for «any»). */
export function cleanSpec(s: RuleSpec): RuleSpec {
  const n = (v: string | null) => (v && v.trim() ? v.trim() : null);
  return {
    ...s,
    protocol: n(s.protocol),
    ports: n(s.ports),
    source: n(s.source),
    destination: n(s.destination),
    interface: n(s.interface),
    comment: n(s.comment),
    target: n(s.target),
  };
}

/** A light check before the round trip (the core is the authority). */
export function specProblem(s: RuleSpec, backend: FirewallBackend): MessageKey | null {
  if (s.ports && !/^\d{1,5}([-:]\d{1,5})?(,\d{1,5}([-:]\d{1,5})?)*$/.test(s.ports.trim()))
    return 'fw.editor.portsHint';
  if ((backend === 'iptables' || backend === 'nftables') && !s.target)
    return 'fw.editor.target.required';
  return null;
}

/** Seconds left of a rollback window that ends at `deadlineLocal` (ms, this clock). */
export function secondsLeft(deadlineLocal: number, now: number): number {
  return Math.max(0, Math.ceil((deadlineLocal - now) / 1000));
}

/** Whether ufw/firewalld/nftables/iptables can be changed here at all. */
export function editable(rules: FirewallRules): boolean {
  return rules.backend !== 'firewalld' || rules.enabled;
}
