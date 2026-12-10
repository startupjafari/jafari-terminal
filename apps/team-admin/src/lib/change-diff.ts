import type {
  Member,
  PendingChange,
  Policy,
  SecuritySettings,
  ServerGroup,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { hasMessage, t, type MessageKey } from '../i18n';
import { formatDuration } from './format';

/** What the console knows to show «before» next to a proposal (admins only). */
export interface DiffContext {
  policies?: readonly Policy[];
  servers?: readonly TeamServer[];
  members?: readonly Pick<Member, 'id' | 'login' | 'role'>[];
  groups?: readonly Pick<ServerGroup, 'id' | 'name'>[];
  security?: SecuritySettings;
}

export interface DiffRow {
  field: string;
  label: string;
  /** Undefined when the current value is unknown (a new object, or not readable). */
  before?: string;
  after: string;
}

/** Fields that only identify the target (never a «change»). */
const SKIP = new Set(['memberId', 'login', 'previousRole', 'id']);

const DURATION_FIELDS = new Set([
  'ttlSecs',
  'maxRequestSecs',
  'pendingChangeTtlSecs',
  'accessRequestTtlSecs',
  'revocationLagSecs',
  'agentSilenceSecs',
]);

function label(field: string): string {
  const key = `change.field.${field}`;
  return hasMessage(key) ? t(key) : field;
}

const dash = '—';

function memberName(ctx: DiffContext, id: string): string {
  return ctx.members?.find((m) => m.id === id)?.login ?? id;
}

/** A value of the original call's body as one readable line. */
export function formatValue(field: string, value: unknown, ctx: DiffContext): string {
  if (value === null || value === undefined || value === '') return dash;
  if (typeof value === 'boolean') return value ? t('change.yes') : t('change.no');
  if (typeof value === 'number') {
    if (DURATION_FIELDS.has(field)) {
      return value === 0 && field === 'maxRequestSecs'
        ? t('change.default')
        : formatDuration(value);
    }
    if (field === 'breakGlassTtlDays') return t('change.days', { n: value });
    return String(value);
  }
  if (typeof value === 'string') {
    if (field === 'role' || field === 'previousRole') {
      const key = `role.${value}`;
      return hasMessage(key) ? t(key as MessageKey) : value;
    }
    if (field === 'groupId') return ctx.groups?.find((g) => g.id === value)?.name ?? value;
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return dash;
    if (field === 'osUsers') {
      return value
        .map(
          (u: { user?: string; principals?: string[] }) =>
            `${u.user ?? '?'} ← ${(u.principals ?? []).join(', ')}`,
        )
        .join('; ');
    }
    if (field === 'groupIds') {
      return value.map((id: string) => ctx.groups?.find((g) => g.id === id)?.name ?? id).join(', ');
    }
    if (field === 'approverMemberIds')
      return value.map((id: string) => memberName(ctx, id)).join(', ');
    if (field === 'environments') {
      return value
        .map((e: string) => (hasMessage(`env.${e}`) ? t(`env.${e}` as MessageKey) : e))
        .join(', ');
    }
    return value.map(String).join(', ');
  }
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (field === 'subjects') {
      const parts: string[] = [];
      const roles = (o.roles as string[] | undefined) ?? [];
      const members = (o.memberIds as string[] | undefined) ?? [];
      const groups = (o.idpGroups as string[] | undefined) ?? [];
      if (roles.length)
        parts.push(`${t('change.subjects.roles')}: ${formatValue('roles', roles, ctx)}`);
      if (members.length) {
        parts.push(
          `${t('change.subjects.members')}: ${members.map((id) => memberName(ctx, id)).join(', ')}`,
        );
      }
      if (groups.length) parts.push(`${t('change.subjects.idpGroups')}: ${groups.join(', ')}`);
      return parts.length ? parts.join('; ') : dash;
    }
    if (field === 'notifyWebhook') return typeof o.url === 'string' ? o.url : dash;
    return JSON.stringify(value);
  }
  return String(value);
}

/** The current state of the target, shaped like the proposal (the original call's body). */
function current(change: PendingChange, ctx: DiffContext): Record<string, unknown> | undefined {
  const id = change.targetId;
  switch (change.kind) {
    case 'policy.update':
      return ctx.policies?.find((p) => p.id === id) as Record<string, unknown> | undefined;
    case 'server.update':
      return ctx.servers?.find((s) => s.id === id) as Record<string, unknown> | undefined;
    case 'member.role': {
      const previous = change.change.previousRole;
      const member = ctx.members?.find((m) => m.id === id);
      return { role: member?.role ?? previous };
    }
    case 'settings.security':
      return ctx.security as Record<string, unknown> | undefined;
    default:
      return undefined;
  }
}

/**
 * Where the «before» column comes from:
 * - `snapshot`: `PendingChange.before`, the target as it was when the change
 *   was proposed (the server's truth; also right for a change decided long
 *   ago, and readable by an auditor);
 * - `current`: no snapshot (an older server), so what the administrators can
 *   read today;
 * - `none`: nothing to compare with (a new object, or not readable).
 */
export type DiffSource = 'snapshot' | 'current' | 'none';

export interface ChangeDiff {
  rows: DiffRow[];
  source: DiffSource;
}

function snapshot(change: PendingChange): Record<string, unknown> | undefined {
  const before = change.before;
  return before && typeof before === 'object' && !Array.isArray(before) ? before : undefined;
}

/**
 * A credentials reset proposes actions, not values, so its snapshot
 * (`passwordSet`, `totpEnabled`) is shown next to the action it is about.
 */
function credentialsResetRows(
  proposed: Record<string, unknown>,
  before: Record<string, unknown>,
): DiffRow[] {
  const rows: DiffRow[] = [];
  const state = (value: unknown, yes: MessageKey, no: MessageKey) =>
    typeof value === 'boolean' ? t(value ? yes : no) : undefined;
  if (proposed.password === true) {
    rows.push({
      field: 'password',
      label: label('password'),
      before: state(before.passwordSet, 'change.password.set', 'change.password.unset'),
      after: t('change.password.replaced'),
    });
  }
  if (proposed.totp === true) {
    rows.push({
      field: 'totp',
      label: label('totp'),
      before: state(before.totpEnabled, 'change.totp.enabled', 'change.totp.notEnabled'),
      after: t('change.totp.cleared'),
    });
  }
  if (proposed.full === true) {
    rows.push({ field: 'full', label: label('full'), after: t('change.yes') });
  }
  return rows;
}

/**
 * The proposal as «field: before → after». For a change of an existing
 * object only what differs is listed; for a new object (or when neither a
 * snapshot nor the current state is readable) every proposed field is.
 */
export function changeDiff(change: PendingChange, ctx: DiffContext): ChangeDiff {
  const proposed = change.change ?? {};
  const snap = snapshot(change);
  if (snap && change.kind === 'member.credentials.reset') {
    return { rows: credentialsResetRows(proposed, snap), source: 'snapshot' };
  }
  const before = snap ?? current(change, ctx);
  const source: DiffSource = snap ? 'snapshot' : before ? 'current' : 'none';
  const rows: DiffRow[] = [];
  for (const [field, value] of Object.entries(proposed)) {
    if (SKIP.has(field)) continue;
    // Write-only secrets are removed from the proposal by the server.
    if (field === 'token' || field === 'initialPassword') continue;
    const after = formatValue(field, value, ctx);
    if (before) {
      const old = formatValue(field, before[field], ctx);
      if (old === after) continue;
      rows.push({ field, label: label(field), before: old, after });
    } else {
      rows.push({ field, label: label(field), after });
    }
  }
  return { rows, source };
}

/** The rows of `changeDiff`. */
export function diffChange(change: PendingChange, ctx: DiffContext): DiffRow[] {
  return changeDiff(change, ctx).rows;
}

/** Whether the signed-in member may approve/reject or cancel (mirrors changes.rs). */
export function changeActions(
  change: Pick<PendingChange, 'status' | 'expiresAt' | 'authorMemberId'>,
  me: Pick<Member, 'id' | 'role'>,
  now: number,
): { decide: boolean; cancel: boolean } {
  const open = change.status === 'pending' && change.expiresAt > now;
  const admin = me.role === 'owner' || me.role === 'admin';
  const author = change.authorMemberId === me.id;
  return { decide: open && admin && !author, cancel: open && admin && author };
}
