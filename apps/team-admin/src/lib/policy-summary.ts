import type {
  Environment,
  Member,
  PolicyInput,
  Role,
  ServerGroup,
} from '@jafari-terminal/shared-types/team';

import { joinList, t, type MessageKey } from '../i18n';
import { maxRequestSecs } from './access';
import { formatDuration } from './format';

export interface PolicyContext {
  members: readonly Pick<Member, 'id' | 'login'>[];
  groups: readonly Pick<ServerGroup, 'id' | 'name'>[];
}

const ROLE_ORDER: readonly Role[] = ['owner', 'admin', 'member', 'auditor'];
const ENV_ORDER: readonly Environment[] = ['production', 'staging', 'development', 'testing'];

/** «Who»: roles, then people, then IdP groups; empty when the policy matches nobody. */
export function policySubjectsText(policy: PolicyInput, ctx: PolicyContext): string {
  const parts: string[] = [];
  for (const role of ROLE_ORDER) {
    if (policy.subjects.roles.includes(role)) {
      parts.push(t(`policy.summary.role.${role}` as MessageKey));
    }
  }
  for (const id of policy.subjects.memberIds) {
    const member = ctx.members.find((m) => m.id === id);
    parts.push(member ? member.login : t('policy.summary.unknownMember', { id }));
  }
  for (const group of policy.subjects.idpGroups) {
    parts.push(t('policy.summary.idpGroup', { name: group }));
  }
  return parts.length ? joinList(parts) : '';
}

/** «What»: environments, then server groups; empty when the policy grants nothing. */
export function policyTargetsText(policy: PolicyInput, ctx: PolicyContext): string {
  const parts: string[] = [];
  const envs = ENV_ORDER.filter((e) => policy.environments.includes(e)).map((e) =>
    t(`env.short.${e}` as MessageKey),
  );
  if (envs.length) parts.push(t('policy.summary.environments', { list: joinList(envs) }));
  const groups = policy.groupIds.map((id) => {
    const group = ctx.groups.find((g) => g.id === id);
    return group ? `«${group.name}»` : t('policy.summary.unknownGroup', { id });
  });
  if (groups.length) parts.push(t('policy.summary.groups', { list: joinList(groups) }));
  return parts.length ? joinList(parts) : '';
}

/**
 * One plain-language line: who gets access to what, for how long, with which
 * restrictions. Shown under the policy editor and in the policy list.
 */
export function policySummary(policy: PolicyInput, ctx: PolicyContext): string {
  const who = policySubjectsText(policy, ctx);
  const what = policyTargetsText(policy, ctx);
  const sentences: string[] = [];
  if (!policy.enabled) sentences.push(t('policy.summary.disabled'));
  if (!who) {
    sentences.push(t('policy.summary.nobody'));
    return sentences.join(' ');
  }
  if (!what) {
    sentences.push(t('policy.summary.nothing', { who }));
    return sentences.join(' ');
  }
  if (policy.requiresApproval) {
    // A just-in-time policy grants nothing by itself: it says who may ask.
    sentences.push(
      t('policy.summary.onRequest', {
        who,
        what,
        max: formatDuration(maxRequestSecs(policy)),
        ttl: formatDuration(policy.ttlSecs),
      }),
    );
    const approvers = (policy.approverMemberIds ?? []).map((id) => {
      const member = ctx.members.find((m) => m.id === id);
      return member ? member.login : t('policy.summary.unknownMember', { id });
    });
    sentences.push(
      approvers.length
        ? t('policy.summary.approvers', { list: joinList(approvers) })
        : t('policy.summary.approversAdmins'),
    );
  } else {
    sentences.push(t('policy.summary.main', { who, what, ttl: formatDuration(policy.ttlSecs) }));
  }

  const port = policy.permitPortForwarding;
  const agent = policy.permitAgentForwarding;
  sentences.push(
    t(
      port && agent
        ? 'policy.summary.forwardBoth'
        : port
          ? 'policy.summary.forwardPort'
          : agent
            ? 'policy.summary.forwardAgent'
            : 'policy.summary.forwardNone',
    ),
  );
  sentences.push(
    policy.sourceAddresses.length
      ? t('policy.summary.sourceOnly', { list: joinList(policy.sourceAddresses, 'disjunction') })
      : t('policy.summary.sourceAny'),
  );
  return sentences.join(' ');
}

/** TD-003: certificate lifetime is 15 minutes to 12 hours. */
export const TTL_MIN_SECS = 15 * 60;
export const TTL_MAX_SECS = 12 * 3600;

export function ttlValid(secs: number): boolean {
  return Number.isInteger(secs) && secs >= TTL_MIN_SECS && secs <= TTL_MAX_SECS;
}

/** IPv4/IPv6 address or CIDR, loosely: enough to catch typos before the server does. */
export function isCidr(value: string): boolean {
  const m = /^([0-9a-fA-F:.]+)(?:\/(\d{1,3}))?$/.exec(value);
  if (!m || !m[1]) return false;
  const addr = m[1];
  const prefix = m[2] === undefined ? undefined : Number(m[2]);
  if (addr.includes(':')) {
    if (!/^[0-9a-fA-F:.]+$/.test(addr) || addr.split(':').length < 3) return false;
    return prefix === undefined || prefix <= 128;
  }
  const octets = addr.split('.');
  if (octets.length !== 4) return false;
  if (!octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) return false;
  return prefix === undefined || prefix <= 32;
}
