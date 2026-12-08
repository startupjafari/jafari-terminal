import type {
  AutoCommand,
  AutoPlan,
  AutoPlanTarget,
  AutoRun,
  AutoRunbook,
  AutoRunbookInput,
  AutoValue,
} from '@jafari-terminal/shared-types';

import { call } from '../../ipc/api';

/**
 * IPC of the automation (ТЗ §30 «Этап 7», ADR-0032). The UI sends runbook
 * ids, typed parameter values and session ids — never a command line: every
 * step is a Command Registry command built in Rust by its module.
 */
export const automationApi = {
  catalog: () => call<AutoCommand[]>('automation_catalog'),
  runbooks: () => call<AutoRunbook[]>('automation_runbooks'),
  save: (id: string | null, input: AutoRunbookInput) =>
    call<AutoRunbook>('automation_runbook_save', { id, input }),
  remove: (id: string) => call<boolean>('automation_runbook_delete', { id }),
  plan: (runbookId: string, params: Record<string, AutoValue>, targets: AutoPlanTarget[]) =>
    call<AutoPlan>('automation_plan', { runbookId, params, targets }),
  discard: (planId: string) => call<void>('automation_plan_discard', { planId }),
  start: (planId: string, confirmed: boolean, typed: string | null) =>
    call<AutoRun>('automation_start', { planId, confirmed, typed }),
  cancel: (runId: string) => call<void>('automation_cancel', { runId }),
  runs: () => call<AutoRun[]>('automation_runs'),
  clearRuns: () => call<void>('automation_runs_clear'),
};
