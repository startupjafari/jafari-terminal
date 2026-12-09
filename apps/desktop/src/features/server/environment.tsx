import type { Environment } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';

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
