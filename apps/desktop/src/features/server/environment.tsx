import { createContext, useContext } from 'react';
import type { ConnectionGroup, Environment } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { isProductionGroup, useProfileGroup } from '../workspace/serverGroup';

/** Every environment, in the order the picker lists them. */
export const ENVIRONMENTS: readonly Environment[] = [
  'none',
  'production',
  'staging',
  'development',
  'test',
];

export function environmentLabel(env: Environment): string {
  return t(`env.${env}` as MessageKey);
}

/**
 * Badge colours: production is the one that must stand out (red), staging
 * warns (amber), development and test are informational. Tokens only, so
 * both themes work.
 */
const BADGE: Record<Exclude<Environment, 'none'>, string> = {
  production: 'bg-destructive text-white',
  staging: 'bg-warning/20 text-warning-foreground dark:text-warning',
  development: 'bg-primary/15 text-primary',
  test: 'bg-muted text-muted-foreground',
};

/** «PROD» / «STAGE» / «DEV» / «TEST» chip; nothing for `none`. */
export function EnvironmentBadge({
  env,
  className,
}: {
  env: Environment | undefined;
  className?: string;
}) {
  if (!env || env === 'none') return null;
  const full = environmentLabel(env);
  return (
    <span
      role="img"
      aria-label={full}
      title={full}
      data-env={env}
      className={cn(
        'shrink-0 rounded-sm px-1 text-caption font-semibold tracking-wide',
        BADGE[env],
        className,
      )}
    >
      {t(`env.short.${env}` as MessageKey)}
    </span>
  );
}

/**
 * The environment a server works in: the profile's own setting; with none set, a
 * «Production» group still counts as production (ADR-0020 framed those before
 * profiles had an environment).
 */
export function effectiveEnvironment(
  env: Environment | undefined,
  group: Pick<ConnectionGroup, 'name'> | null | undefined,
): Environment {
  if (env && env !== 'none') return env;
  return isProductionGroup(group) ? 'production' : 'none';
}

/** The effective environment of profile `profileId` (`none` for no profile). */
export function useProfileEnvironment(profileId: string | null | undefined): Environment {
  const env = useProfiles((s) =>
    profileId ? s.profiles.find((p) => p.id === profileId)?.environment : undefined,
  );
  return effectiveEnvironment(env, useProfileGroup(profileId));
}

/** The effective environment of the server SSH session `sessionId` is connected to. */
export function useSessionEnvironment(sessionId: string | null | undefined): Environment {
  const profileId = useSessions((s) => {
    const kind = sessionId ? s.sessions[sessionId]?.kind : undefined;
    return kind?.type === 'ssh' ? kind.profileId : null;
  });
  return useProfileEnvironment(profileId);
}

/**
 * Set by a surface that already glows as a whole (the server workspace under its
 * section bar): the terminal panes inside it do not glow a second time.
 */
const GlowFramed = createContext(false);
export const EnvironmentGlowFrame = GlowFramed.Provider;
export const useEnvironmentGlowFramed = () => useContext(GlowFramed);

/**
 * Soft ambient glow around a server surface, coloured by its environment
 * (ADR-0039): a muted 1 px line, colour fading out ~18 px inwards and ~4 px
 * outwards. Static, `aria-hidden`, `pointer-events: none` and absolutely
 * placed, so it never takes clicks or changes a size; the look is `.env-glow`
 * in styles/index.css. The parent must be `relative` (and `isolate`, so the
 * layer stays inside it). Nothing for `none`.
 */
export function EnvironmentGlow({
  env,
  className,
}: {
  env: Environment | undefined;
  className?: string;
}) {
  if (!env || env === 'none') return null;
  return (
    <div aria-hidden data-slot="env-glow" data-env={env} className={cn('env-glow', className)} />
  );
}
