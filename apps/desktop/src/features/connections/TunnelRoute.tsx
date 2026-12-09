import { ArrowRight, Laptop, Server, Shuffle, Target } from 'lucide-react';
import type { SshProfile, TunnelProfile } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { tunnelRoute, type RouteNode } from './tunnelRouteModel';

const ICON: Record<RouteNode['role'], typeof Laptop> = {
  here: Laptop,
  jump: Shuffle,
  server: Server,
  target: Target,
};

/** The tunnel's way as boxes and arrows (ТЗ §22); the SSH legs are marked. */
export function TunnelRoute({
  tunnel,
  server,
  jump,
}: {
  tunnel: TunnelProfile;
  server: SshProfile | undefined;
  jump: SshProfile | undefined;
}) {
  const nodes = tunnelRoute(tunnel, server, jump);
  // The legs between here, the jump and the server go inside SSH.
  const sshLeg = (a: RouteNode, b: RouteNode) => a.role !== 'target' && b.role !== 'target';
  return (
    <ol aria-label={t('tun.route')} className="flex flex-wrap items-center gap-1 text-caption">
      {nodes.map((n, i) => {
        const Icon = ICON[n.role];
        const next = nodes[i + 1];
        return (
          <li key={`${n.role}-${i}`} className="flex max-w-full min-w-0 items-center gap-1">
            <span
              className={cn(
                'flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 ring-1',
                n.role === 'target' ? 'ring-primary/40' : 'ring-border',
              )}
            >
              <Icon className="size-(--icon) shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-medium" title={n.title}>
                  {n.title}
                </span>
                {n.detail && (
                  <span className="truncate font-mono text-muted-foreground" title={n.detail}>
                    {n.detail}
                  </span>
                )}
              </span>
            </span>
            {next && (
              <span className="flex items-center gap-0.5 text-muted-foreground" aria-hidden>
                {sshLeg(n, next) && (
                  <span className="text-caption font-medium">{t('tun.edge.ssh')}</span>
                )}
                <ArrowRight className="size-(--icon)" />
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
