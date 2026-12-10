import type { DeviceStatus, Environment, Role } from '@jafari-terminal/shared-types/team';

import { hasMessage, t, type MessageKey } from '../i18n';
import type { CaState } from '../lib/ca';
import type { EnforcementKind } from '../lib/enforcement';
import type { AgentHealth } from '../lib/health';
import type { Severity } from '../lib/notifications';
import { cn } from '../lib/utils';
import { Badge, type BadgeProps } from '../ui/badge';

/**
 * Same colours as the desktop app's EnvironmentBadge
 * (apps/desktop/src/features/server/environment.tsx): production must stand
 * out, staging warns, development and testing are informational.
 */
const ENV_BADGE: Record<Environment, string> = {
  production: 'bg-destructive text-white',
  staging: 'bg-warning/20 text-warning-foreground dark:text-warning',
  development: 'bg-primary/15 text-primary',
  testing: 'bg-muted text-muted-foreground',
};

/** «PROD» / «STAGE» / «DEV» / «TEST» chip. */
export function EnvBadge({ env, className }: { env: Environment; className?: string }) {
  const full = t(`env.${env}` as MessageKey);
  return (
    <span
      role="img"
      aria-label={full}
      title={full}
      data-env={env}
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[0.6875rem] leading-none font-semibold tracking-wide',
        ENV_BADGE[env],
        className,
      )}
    >
      {t(`env.short.${env}` as MessageKey)}
    </span>
  );
}

const ROLE_VARIANT: Record<Role, BadgeProps['variant']> = {
  owner: 'default',
  admin: 'info',
  member: 'secondary',
  auditor: 'outline',
};

export function RoleBadge({ role }: { role: Role }) {
  return <Badge variant={ROLE_VARIANT[role]}>{t(`role.${role}` as MessageKey)}</Badge>;
}

const DEVICE_VARIANT: Record<DeviceStatus, BadgeProps['variant']> = {
  pending: 'warning',
  active: 'success',
  disabled: 'secondary',
};

export function DeviceStatusBadge({ status }: { status: DeviceStatus }) {
  return (
    <Badge variant={DEVICE_VARIANT[status]}>{t(`device.status.${status}` as MessageKey)}</Badge>
  );
}

const HEALTH_VARIANT: Record<AgentHealth, BadgeProps['variant']> = {
  ok: 'success',
  notEnrolled: 'secondary',
  krlBehind: 'warning',
  stale: 'destructive',
  neverSeen: 'warning',
  error: 'destructive',
};

export function AgentHealthBadge({ health }: { health: AgentHealth }) {
  return (
    <Badge variant={HEALTH_VARIANT[health]}>{t(`agent.health.${health}` as MessageKey)}</Badge>
  );
}

const SOURCE_VARIANT: Record<string, BadgeProps['variant']> = {
  server: 'info',
  agent: 'success',
  client: 'warning',
};

/**
 * Where an audit record comes from. `client` is what a Terminal reported about
 * itself (threat T12): the badge says so in words, not only by colour.
 */
export function AuditSourceBadge({ source }: { source: string }) {
  const known = source === 'server' || source === 'agent' || source === 'client';
  return (
    <Badge
      variant={SOURCE_VARIANT[source] ?? 'outline'}
      title={known ? t(`audit.source.${source}.hint` as MessageKey) : undefined}
    >
      {known ? t(`audit.source.${source}` as MessageKey) : source}
    </Badge>
  );
}

const ENFORCEMENT_VARIANT: Record<EnforcementKind, BadgeProps['variant']> = {
  off: 'secondary',
  on: 'success',
  exceptions: 'warning',
  pending: 'warning',
  notInEffect: 'destructive',
  unreported: 'warning',
  turningOff: 'warning',
};

/** Certificates-only enforcement as the agent reports it (in words, not only colour). */
export function EnforcementBadge({ kind }: { kind: EnforcementKind }) {
  return (
    <Badge variant={ENFORCEMENT_VARIANT[kind]}>{t(`enforcement.${kind}` as MessageKey)}</Badge>
  );
}

const SEVERITY_VARIANT: Record<Severity, BadgeProps['variant']> = {
  info: 'info',
  warning: 'warning',
  critical: 'destructive',
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  return (
    <Badge variant={SEVERITY_VARIANT[severity]}>{t(`severity.${severity}` as MessageKey)}</Badge>
  );
}

const STATUS_VARIANT: Record<string, BadgeProps['variant']> = {
  pending: 'warning',
  approved: 'success',
  denied: 'destructive',
  rejected: 'destructive',
  cancelled: 'secondary',
  expired: 'secondary',
  revoked: 'destructive',
};

/** Status of an access request or a pending change (both are lower-case words). */
export function DecisionStatusBadge({ status }: { status: string }) {
  const key = `decision.status.${status}`;
  return (
    <Badge variant={STATUS_VARIANT[status] ?? 'outline'}>{hasMessage(key) ? t(key) : status}</Badge>
  );
}

const CA_STATE_VARIANT: Record<CaState, BadgeProps['variant']> = {
  signing: 'success',
  'trust-only': 'warning',
  retired: 'secondary',
};

export function CaStateBadge({ state }: { state: CaState }) {
  return <Badge variant={CA_STATE_VARIANT[state]}>{t(`cas.state.${state}` as MessageKey)}</Badge>;
}
