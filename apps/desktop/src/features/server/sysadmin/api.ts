import type {
  AuthorizedKeys,
  CalendarRuns,
  CommandOutput,
  CronCheck,
  CronEdit,
  CronRunTarget,
  KeyChange,
  PackageDetails,
  PackageHistory,
  PackageOverview,
  PackagePlan,
  PathPermissions,
  PermChange,
  PlanKind,
  Repository,
  SchedulerOverview,
  SearchHit,
  SysadminSudoInput as SudoInput,
  TimerAction,
  UserAction,
  UsersOverview,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * IPC of the sysadmin sections (ADR-0027): typed requests only — the core
 * builds every command line. `sudoInput` is the section's sudo choice for
 * this one call; `confirmed` comes from `runConfirmed`.
 */
export const sysadminApi = {
  users: (sessionId: string, sudoInput: SudoInput) =>
    call<UsersOverview>('users_overview', { sessionId, sudoInput }),
  userAction: (sessionId: string, action: UserAction, sudoInput: SudoInput, confirmed: boolean) =>
    call<void>('users_action', { sessionId, action, sudoInput, confirmed }),
  keys: (sessionId: string, home: string, sudoInput: SudoInput) =>
    call<AuthorizedKeys>('users_keys', { sessionId, home, sudoInput }),
  keysChange: (sessionId: string, change: KeyChange, sudoInput: SudoInput, confirmed: boolean) =>
    call<void>('users_keys_change', { sessionId, change, sudoInput, confirmed }),
  perms: (sessionId: string, path: string, sudoInput: SudoInput) =>
    call<PathPermissions>('users_perms', { sessionId, path, sudoInput }),
  permsChange: (sessionId: string, change: PermChange, sudoInput: SudoInput, confirmed: boolean) =>
    call<void>('users_perms_change', { sessionId, change, sudoInput, confirmed }),

  sched: (sessionId: string, sudoInput: SudoInput) =>
    call<SchedulerOverview>('sched_overview', { sessionId, sudoInput }),
  cronCheck: (expression: string, nowMs: number, offsetMinutes: number) =>
    call<CronCheck>('sched_cron_check', { expression, nowMs, offsetMinutes }),
  cronEdit: (
    sessionId: string,
    owner: string,
    checksum: string,
    edit: CronEdit,
    sudoInput: SudoInput,
    confirmed: boolean,
  ) => call<void>('sched_cron_edit', { sessionId, owner, checksum, edit, sudoInput, confirmed }),
  cronRun: (sessionId: string, target: CronRunTarget, sudoInput: SudoInput, confirmed: boolean) =>
    call<CommandOutput>('sched_cron_run', { sessionId, target, sudoInput, confirmed }),
  timerAction: (
    sessionId: string,
    unit: string,
    action: TimerAction,
    sudoInput: SudoInput,
    confirmed: boolean,
  ) => call<void>('sched_timer_action', { sessionId, unit, action, sudoInput, confirmed }),
  calendar: (sessionId: string, expressions: string[]) =>
    call<CalendarRuns[]>('sched_calendar', { sessionId, expressions }),

  packages: (sessionId: string, sudoInput: SudoInput) =>
    call<PackageOverview>('pkg_overview', { sessionId, sudoInput }),
  search: (sessionId: string, query: string, sudoInput: SudoInput) =>
    call<SearchHit[]>('pkg_search', { sessionId, query, sudoInput }),
  details: (sessionId: string, name: string, sudoInput: SudoInput) =>
    call<PackageDetails>('pkg_details', { sessionId, name, sudoInput }),
  repos: (sessionId: string, sudoInput: SudoInput) =>
    call<Repository[]>('pkg_repos', { sessionId, sudoInput }),
  history: (sessionId: string, sudoInput: SudoInput) =>
    call<PackageHistory>('pkg_history', { sessionId, sudoInput }),
  plan: (sessionId: string, kind: PlanKind, packages: string[], sudoInput: SudoInput) =>
    call<PackagePlan>('pkg_plan', { sessionId, kind, packages, sudoInput }),
  change: (
    sessionId: string,
    kind: PlanKind,
    packages: string[],
    sudoInput: SudoInput,
    confirmed: boolean,
  ) => call<CommandOutput>('pkg_change', { sessionId, kind, packages, sudoInput, confirmed }),
  refresh: (sessionId: string, sudoInput: SudoInput, confirmed: boolean) =>
    call<CommandOutput>('pkg_refresh', { sessionId, sudoInput, confirmed }),
};
