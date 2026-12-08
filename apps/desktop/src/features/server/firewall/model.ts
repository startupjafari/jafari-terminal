import type {
  ChangeState,
  FirewallBackend,
  FirewallRule,
  FirewallRules,
  RiskReason,
  RuleAction,
  RuleDirection,
  RuleSpec,
  SshContext,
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

// ── ui3-security: rule descriptions and the SSH guard (ТЗ §30) ──

/** Words for a rule's action: what happens to the packets. */
const ACTION_VERB: Record<RuleAction, MessageKey> = {
  allow: 'ui3.security.fw.verb.allow',
  deny: 'ui3.security.fw.verb.deny',
  reject: 'ui3.security.fw.verb.reject',
  limit: 'ui3.security.fw.verb.limit',
  log: 'ui3.security.fw.verb.log',
  jump: 'ui3.security.fw.verb.jump',
  nat: 'ui3.security.fw.verb.nat',
  other: 'ui3.security.fw.verb.other',
};

const DIRECTION_NOUN: Record<RuleDirection, MessageKey> = {
  in: 'ui3.security.fw.noun.in',
  out: 'ui3.security.fw.noun.out',
  forward: 'ui3.security.fw.noun.forward',
  other: 'ui3.security.fw.noun.other',
};

/** Allow / block / neither — the two kinds the table tells apart at a glance. */
export type Effect = 'allow' | 'block' | 'limit' | 'other';

export function effectOf(a: RuleAction): Effect {
  if (a === 'allow') return 'allow';
  if (a === 'deny' || a === 'reject') return 'block';
  if (a === 'limit') return 'limit';
  return 'other';
}

/** What a rule does, in one sentence («Разрешить входящие TCP на порт 22 с любого адреса»). */
export function describeRule(
  r: Pick<
    FirewallRule,
    | 'action'
    | 'actionDetail'
    | 'direction'
    | 'protocol'
    | 'ports'
    | 'source'
    | 'destination'
    | 'interface'
    | 'establishedOnly'
  >,
  tr: (key: MessageKey, vars?: Record<string, string | number>) => string,
): string {
  const parts = [tr(ACTION_VERB[r.action], { detail: r.actionDetail ?? '' }).trim()];
  parts.push(tr(DIRECTION_NOUN[r.direction]));
  if (r.protocol) parts.push(r.protocol.toUpperCase());
  if (r.ports) {
    parts.push(
      tr(/[,:\-\s]/.test(r.ports) ? 'ui3.security.fw.toPorts' : 'ui3.security.fw.toPort', {
        ports: r.ports,
      }),
    );
  }
  parts.push(
    r.source
      ? tr('ui3.security.fw.from', { source: r.source })
      : tr('ui3.security.fw.fromAnywhere'),
  );
  if (r.destination) parts.push(tr('ui3.security.fw.toAddr', { destination: r.destination }));
  if (r.interface) parts.push(tr('ui3.security.fw.via', { iface: r.interface }));
  if (r.establishedOnly) parts.push(tr('ui3.security.fw.establishedOnly'));
  return parts.filter(Boolean).join(' ');
}

function ipv4(text: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return null;
  return ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;
}

/**
 * Whether `source` (an address, a CIDR, «any») may include `client`: `true` —
 * surely, `false` — surely not, `null` — cannot tell here (IPv6, names, sets).
 */
export function sourceCovers(source: string | null, client: string): boolean | null {
  const s = (source ?? '').trim();
  if (!s || s === 'any' || s === 'anywhere' || s === '0.0.0.0/0' || s === '::/0') return true;
  if (s === client) return true;
  const c = ipv4(client);
  const [net, bitsText] = s.split('/');
  const n = ipv4(net ?? '');
  if (c === null || n === null) return null;
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (c & mask) >>> 0 === (n & mask) >>> 0;
}

/** How a rule bears on the current SSH session (a hint for the table: the core decides). */
export type SshTouch = { effect: Effect; sure: boolean } | null;

export function sshTouch(
  r: Pick<
    FirewallRule,
    'action' | 'direction' | 'protocol' | 'ports' | 'source' | 'establishedOnly'
  >,
  ssh: SshContext,
): SshTouch {
  if (!ssh.serverPort || r.direction !== 'in' || r.establishedOnly) return null;
  if (r.protocol && r.protocol.toLowerCase() !== 'tcp') return null;
  if (!portCovers(r.ports, ssh.serverPort)) return null;
  const covered = ssh.clientIp ? sourceCovers(r.source, ssh.clientIp) : null;
  if (covered === false) return null;
  const effect = effectOf(r.action);
  if (effect === 'other') return null;
  return { effect, sure: covered === true };
}

/** `22`, `80,443`, `6000:6007`, `ssh`; empty — every port. */
export function portCovers(ports: string | null, port: number): boolean {
  if (ports === null || ports.trim() === '') return true;
  return ports.split(/[,\s]+/).some((part) => {
    const p = part.replace(/\/(tcp|udp)$/i, '');
    const range = /^(\d+)[:-](\d+)$/.exec(p);
    if (range) return port >= Number(range[1]) && port <= Number(range[2]);
    if (/^\d+$/.test(p)) return Number(p) === port;
    return p.toLowerCase() === 'ssh' && port === 22;
  });
}

/**
 * A local warning for the editor before the core's review: the new rule
 * would drop the current SSH connection, or the deleted one is what lets it
 * in, or ufw is switched on with incoming denied and no rule for SSH. The
 * core still checks every change and refuses what would cut SSH.
 */
export function sshWarning(
  change:
    | { kind: 'spec'; spec: RuleSpec }
    | { kind: 'delete'; rule: FirewallRule | undefined }
    | { kind: 'toggle'; enabled: boolean },
  rules: FirewallRules,
  ssh: SshContext,
): MessageKey | null {
  if (!ssh.serverPort) return null;
  if (change.kind === 'spec') {
    const s = change.spec;
    const touch = sshTouch(
      {
        action: s.action,
        direction: s.direction,
        protocol: s.protocol,
        ports: s.ports,
        source: s.source,
        establishedOnly: false,
      },
      ssh,
    );
    return touch?.effect === 'block' ? 'ui3.security.fw.warn.blocks' : null;
  }
  if (change.kind === 'delete') {
    const touch = change.rule ? sshTouch(change.rule, ssh) : null;
    return touch?.effect === 'allow' || touch?.effect === 'limit'
      ? 'ui3.security.fw.warn.deletesAllow'
      : null;
  }
  if (rules.backend !== 'ufw' || !change.enabled) return null;
  const incoming = rules.policies.find(
    (p) => p.direction === 'in' || /incoming|input/i.test(p.name),
  );
  if (!incoming || !/deny|drop|reject/i.test(incoming.policy)) return null;
  const allowed = rules.rules.some((r) => {
    const touch = sshTouch(r, ssh);
    return touch && touch.effect !== 'block';
  });
  return allowed ? null : 'ui3.security.fw.warn.enableNoSsh';
}
// ── end ui3-security ──
