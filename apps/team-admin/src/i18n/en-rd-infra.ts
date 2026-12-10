import type { ruRdInfra } from './ru-rd-infra';

/** English strings of the «infra» redesign agent: the same keys as `ru-rd-infra.ts`. */
export const enRdInfra: Record<keyof typeof ruRdInfra, string> = {
  'servers.kpi.total': 'Servers',
  'servers.kpi.totalHint': '{n} in production',
  'servers.kpi.healthy': 'Agent healthy',
  'servers.kpi.healthyHint': 'of {n} with an agent',
  'servers.kpi.attention': 'Need attention',
  'servers.kpi.attentionHint': 'agent behind or failing',
  'servers.kpi.noAgent': 'Without an agent',
  'servers.kpi.noAgentHint': 'configured by hand',
  'servers.search': 'Search by name, host or OS user',
  'servers.col.access': 'Group and OS users',
  'servers.moreProblems': '+{n} more',
  'servers.details.open': 'Details of server {name}',
  'servers.details.edit': 'Edit',
  'servers.details.server': 'Server',
  'servers.details.copyHost': 'Copy address',
  'servers.details.state': 'State',
  'servers.details.krl': 'Revocation list (KRL)',
  'servers.details.config': 'Configuration',
  'servers.details.version': 'Agent version',
  'servers.details.hostCert': 'Host certificate',
  'servers.details.hostCert.yes': 'Installed',
  'servers.details.hostCert.no': 'None',
  'servers.details.problems': 'Agent problems',
  'servers.details.ofExpected': 'version {applied} of {expected}',
};
