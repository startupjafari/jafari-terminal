import type {
  AutoCommand,
  AutoCompareOp,
  AutoModule,
  AutoRunStatus,
  AutoStepReason,
  AutoStepStatus,
  Danger,
} from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../shared/i18n';
import { ru } from '../../shared/i18n/ru';

/** Whether `key` is in the catalogs (dynamic keys built from Rust ids). */
function known(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(ru, key);
}

/** A step's name: the UI's own string, else the registry's label. */
export function commandLabel(cmd: AutoCommand | string, catalog?: readonly AutoCommand[]): string {
  const id = typeof cmd === 'string' ? cmd : cmd.command;
  const key = `auto.cmd.${id}`;
  if (known(key)) return t(key);
  const c = typeof cmd === 'string' ? catalog?.find((x) => x.command === id) : cmd;
  return c?.label || id;
}

export function fieldLabel(name: string): string {
  const key = `auto.field.${name}`;
  return known(key) ? t(key) : name;
}

export function factLabel(name: string): string {
  const key = `auto.fact.${name}`;
  return known(key) ? t(key) : name;
}

export function optionLabel(value: string): string {
  const key = `auto.opt.${value}`;
  return known(key) ? t(key) : value;
}

export function moduleLabel(m: AutoModule): string {
  return t(`auto.module.${m}` as MessageKey);
}

export function opLabel(op: AutoCompareOp): string {
  return t(`auto.op.${op}` as MessageKey);
}

export function stepStatusLabel(s: AutoStepStatus): string {
  return t(`auto.step.${s}` as MessageKey);
}

export function runStatusLabel(s: AutoRunStatus): string {
  return t(`auto.run.${s}` as MessageKey);
}

export function reasonLabel(r: AutoStepReason): string {
  return t(`auto.reason.${r}` as MessageKey);
}

export function dangerLabel(d: Danger): string {
  return t(`auto.danger.${d}` as MessageKey);
}

/** Error codes of the automation in the UI language. */
const CODES: Record<string, MessageKey> = {
  'automation.name_taken': 'auto.err.nameTaken',
  'automation.plan_expired': 'auto.err.planExpired',
  'automation.confirmation_required': 'auto.err.confirm',
  'automation.name_mismatch': 'auto.err.nameMismatch',
  'automation.no_docker': 'auto.err.noDocker',
  'automation.missing_tool': 'auto.err.missingTool',
  'automation.compose_not_found': 'auto.err.composeNotFound',
  'automation.not_posix': 'auto.err.notPosix',
  'services.no_manager': 'auto.err.noServiceManager',
  'services.unsupported': 'auto.err.unsupported',
  'sysadmin.missing_tool': 'auto.err.noPackageManager',
  'remote.not_ssh': 'auto.err.notConnected',
  not_found: 'auto.err.notConnected',
};

export function codeLabel(code: string): string | null {
  const key = CODES[code];
  return key ? t(key) : null;
}

/** The catalog ids that have their own strings (kept in step with Rust). */
export const KNOWN_COMMANDS = [
  'services.start',
  'services.stop',
  'services.restart',
  'services.reload',
  'services.enable',
  'services.disable',
  'services.reset_failed',
  'services.daemon_reload',
  'services.detail',
  'docker.start',
  'docker.stop',
  'docker.restart',
  'docker.image_pull',
  'docker.compose_pull',
  'docker.compose_up',
  'docker.compose_restart',
  'docker.compose_start',
  'docker.compose_stop',
  'docker.compose_build',
  'docker.compose_down',
  'docker.containers',
  'docker.logs',
  'logs.journal',
  'pkg.refresh',
  'pkg.plan',
  'pkg.install',
  'pkg.upgrade',
  'pkg.remove',
  'git.fetch',
  'git.pull',
  'sched.timer_run',
  'net.port_check',
  'automation.wait',
] as const;
