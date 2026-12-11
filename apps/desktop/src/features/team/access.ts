import { useEffect, useState } from 'react';
import type {
  AccessRequest,
  Environment as TeamEnvironment,
  RequestableAccess,
} from '@jafari-terminal/shared-types/team';

import { t } from '../../shared/i18n';
import { environmentLabel } from '../server/environment';
import { teamEnvironment } from './ids';

/**
 * Access on request (docs/teams/CLIENT_IPC.md, «Доступ по запросу»): what the
 * form offers, its checks — the core's, before the network — and how a request
 * reads. All times are Unix seconds.
 */

/** The shortest request the Team Server takes (`MIN_REQUEST_SECS`). */
export const MIN_REQUEST_SECS = 5 * 60;
/** The longest reason (characters, after trimming), as the core checks it. */
export const MAX_REASON_CHARS = 500;
/** The longest decision comment. */
export const MAX_COMMENT_CHARS = 500;

/** One thing that can be asked for: an environment or a server group. */
export interface AccessTarget {
  /** `env:<environment>` or `group:<id>` — the form's choice value. */
  key: string;
  environment: TeamEnvironment | null;
  groupId: string | null;
  name: string;
  /** The longest stay any policy offering it allows (the server picks that one). */
  maxSecs: number;
}

/**
 * The targets the policies offer, each once: two policies offering the same
 * environment become one choice with the longer limit — the Team Server picks
 * the policy that allows the longest stay.
 */
export function accessTargets(offer: readonly RequestableAccess[]): AccessTarget[] {
  const byKey = new Map<string, AccessTarget>();
  const add = (target: AccessTarget) => {
    const seen = byKey.get(target.key);
    if (!seen || seen.maxSecs < target.maxSecs) byKey.set(target.key, target);
  };
  for (const p of offer) {
    for (const env of p.environments)
      add({
        key: `env:${env}`,
        environment: env,
        groupId: null,
        name: environmentLabel(teamEnvironment(env)),
        maxSecs: p.maxDurationSecs,
      });
    for (const g of p.groups)
      add({
        key: `group:${g.id}`,
        environment: null,
        groupId: g.id,
        name: g.name,
        maxSecs: p.maxDurationSecs,
      });
  }
  const envs = [...byKey.values()].filter((x) => x.environment);
  const groups = [...byKey.values()].filter((x) => x.groupId);
  groups.sort((a, b) => a.name.localeCompare(b.name));
  return [...envs, ...groups];
}

const PRESETS = [15, 30, 60, 120, 240, 480, 720, 1440, 4320, 10080].map((m) => m * 60);

/** Durations to pick from: the usual steps up to `maxSecs`, and the limit itself. */
export function durationChoices(maxSecs: number): number[] {
  if (maxSecs < MIN_REQUEST_SECS) return [];
  const list = PRESETS.filter((s) => s <= maxSecs);
  if (!list.includes(maxSecs)) list.push(maxSecs);
  if (list[0] !== undefined && list[0] > MIN_REQUEST_SECS && maxSecs > MIN_REQUEST_SECS)
    list.unshift(MIN_REQUEST_SECS);
  return list;
}

/** The duration the form starts with: an hour, or less when the policy allows less. */
export function defaultDuration(maxSecs: number): number {
  const list = durationChoices(maxSecs);
  return list.includes(3600) ? 3600 : (list[list.length - 1] ?? MIN_REQUEST_SECS);
}

export interface AccessFormValues {
  target: AccessTarget | null;
  durationSecs: number;
  reason: string;
}

export type AccessFormErrors = Partial<Record<'target' | 'duration' | 'reason', string>>;

/** The core's checks of `team_access_request`, said per field before anything is sent. */
export function validateAccessForm(values: AccessFormValues): AccessFormErrors {
  const errors: AccessFormErrors = {};
  if (!values.target) errors.target = t('team.access.error.target');
  const secs = values.durationSecs;
  if (!Number.isInteger(secs) || secs < MIN_REQUEST_SECS)
    errors.duration = t('team.access.error.durationMin');
  else if (values.target && secs > values.target.maxSecs)
    errors.duration = t('team.access.error.durationMax', {
      max: formatDuration(values.target.maxSecs),
    });
  const reason = values.reason.trim();
  if (!reason) errors.reason = t('team.access.error.reasonEmpty');
  else if (charCount(reason) > MAX_REASON_CHARS)
    errors.reason = t('team.access.error.reasonLong', { max: MAX_REASON_CHARS });
  return errors;
}

/** Characters as the core counts them (Unicode scalar values, not UTF-16 units). */
export function charCount(text: string): number {
  return [...text].length;
}

/** «45 мин», «2 ч», «1 ч 30 мин», «3 дн» — a request's length. */
export function formatDuration(secs: number): string {
  const mins = Math.max(0, Math.round(secs / 60));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rest = mins % 60;
  if (days > 0)
    return hours > 0 ? t('team.dur.dh', { d: days, h: hours }) : t('team.dur.d', { n: days });
  if (hours > 0)
    return rest > 0 ? t('team.dur.hmin', { h: hours, m: rest }) : t('team.dur.h', { n: hours });
  return t('team.dur.min', { n: rest });
}

/** What is left of a grant: «ещё 25 мин», «меньше минуты». */
export function formatLeft(secs: number): string {
  if (secs < 60) return t('team.access.leftLessMinute');
  // Rounded up: «ещё 1 мин» until the very last minute.
  return t('team.access.left', { time: formatDuration(Math.ceil(secs / 60) * 60) });
}

/**
 * How a request reads now. `approved` splits in two: the grant is in force
 * (`active`) or has run its time (`ended`) — the request stays `approved`.
 */
export type RequestState =
  'pending' | 'active' | 'ended' | 'denied' | 'cancelled' | 'expired' | 'revoked';

export function requestState(r: AccessRequest, nowSecs: number): RequestState {
  if (r.status !== 'approved') return r.status;
  return (r.grantExpiresAt ?? 0) > nowSecs ? 'active' : 'ended';
}

/** The kit badge tone for each state (with its word, never colour alone). */
export const STATE_TONE: Record<RequestState, 'warning' | 'success' | 'secondary' | 'destructive'> =
  {
    pending: 'warning',
    active: 'success',
    ended: 'secondary',
    denied: 'destructive',
    cancelled: 'secondary',
    expired: 'secondary',
    revoked: 'destructive',
  };

/**
 * What a request asks for, in words: the environment's name, or the group's
 * (the name the request carries; without one — from what the member may ask
 * for, else the certificate principal: an approver's inbox holds other
 * people's groups).
 */
export function requestTarget(
  r: Pick<AccessRequest, 'environment' | 'groupId' | 'principal' | 'groupName'>,
  offer: readonly RequestableAccess[] | null,
): string {
  if (r.environment) return environmentLabel(teamEnvironment(r.environment));
  // Phase 3: the request carries the group's name as it was when asked. An older
  // Team Server does not send it: then as before, from the offer or the principal.
  const group = offer?.flatMap((p) => p.groups).find((g) => g.id === r.groupId);
  return t('team.access.target.group', {
    name: r.groupName?.trim() || group?.name || r.principal,
  });
}

/** Unix seconds now, re-read every `everyMs` (remaining time of grants). */
export function useNowSecs(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
