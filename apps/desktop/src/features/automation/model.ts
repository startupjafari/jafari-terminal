import type {
  AutoBinding,
  AutoCommand,
  AutoFactKind,
  AutoField,
  AutoParam,
  AutoParamKind,
  AutoRun,
  AutoRunbook,
  AutoRunbookInput,
  AutoStep,
  AutoTarget,
  AutoValue,
  Environment,
  SessionInfo,
  SshProfile,
} from '@jafari-terminal/shared-types';

/**
 * Pure helpers of the automation UI (ADR-0032): drafts, value parsing,
 * which servers can be targets, «run again». Rules that matter for safety
 * (validation, binding, confirmation) live in Rust; these only shape input.
 */

export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function emptyInput(): AutoRunbookInput {
  return { name: '', description: '', params: [], steps: [], parallel: 1 };
}

export function toInput(rb: AutoRunbook): AutoRunbookInput {
  return {
    name: rb.name,
    description: rb.description,
    params: rb.params.map((p) => ({ ...p })),
    steps: rb.steps.map((s) => ({ ...s, fields: { ...s.fields } })),
    parallel: rb.parallel,
  };
}

export function newStep(command: string): AutoStep {
  return {
    id: newId(),
    command,
    fields: {},
    sudo: false,
    when: { type: 'always' },
    expect: null,
    continueOnFailure: false,
    note: '',
  };
}

/** `a, b  c` → `['a', 'b', 'c']`. */
export function parseList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function formatValue(v: AutoValue | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

/** The parameter type a field takes. */
export function paramKindFor(field: AutoField): AutoParamKind {
  switch (field.kind.type) {
    case 'number':
      return 'number';
    case 'bool':
      return 'bool';
    case 'list':
      return 'list';
    default:
      return 'text';
  }
}

/** A typed value from what a text box holds (`null`: not a value of that kind). */
export function parseValue(kind: AutoParamKind | AutoFactKind, text: string): AutoValue | null {
  switch (kind) {
    case 'number': {
      const t = text.trim();
      if (!/^-?\d+$/.test(t)) return null;
      return Number(t);
    }
    case 'bool':
      return text === 'true';
    case 'list':
      return parseList(text);
    default:
      return text;
  }
}

export function defaultFor(kind: AutoParamKind | AutoFactKind): AutoValue {
  switch (kind) {
    case 'number':
      return 0;
    case 'bool':
      return false;
    case 'list':
      return [];
    default:
      return '';
  }
}

/** The binding a field starts with in the editor. */
export function fieldBinding(step: AutoStep, field: AutoField): AutoBinding | undefined {
  return step.fields[field.name];
}

export function commandOf(catalog: readonly AutoCommand[], id: string): AutoCommand | undefined {
  return catalog.find((c) => c.command === id);
}

/** Parameters whose type fits a field. */
export function paramsFor(params: readonly AutoParam[], field: AutoField): AutoParam[] {
  const kind = paramKindFor(field);
  return params.filter((p) => p.kind === kind);
}

/** The values to send for a run: what was typed, else the default. */
export function runArgs(
  params: readonly AutoParam[],
  typed: Record<string, string>,
): { args: Record<string, AutoValue>; missing: string[]; invalid: string[] } {
  const args: Record<string, AutoValue> = {};
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const p of params) {
    const raw = typed[p.name];
    // Blank means «not given»: the default stands in, else it is missing.
    if (raw === undefined || raw.trim() === '') {
      if (p.default === null || p.default === undefined) missing.push(p.name);
      continue;
    }
    const v = parseValue(p.kind, raw);
    if (v === null) invalid.push(p.name);
    else args[p.name] = v;
  }
  return { args, missing, invalid };
}

// ---- targets --------------------------------------------------------------------

/** A server a run can target: one connected SSH session per profile. */
export interface ServerChoice {
  sessionId: string;
  profileId: string;
  name: string;
  address: string;
  environment: Environment;
  groupId: string | null;
}

export function connectedServers(
  sessions: Readonly<Record<string, SessionInfo>>,
  profiles: readonly SshProfile[],
): ServerChoice[] {
  const seen = new Set<string>();
  const out: ServerChoice[] = [];
  const list = Object.values(sessions).sort((a, b) => a.createdAt - b.createdAt);
  for (const s of list) {
    if (s.state !== 'connected' || s.kind.type !== 'ssh') continue;
    const k = s.kind;
    // Two tabs to one server are one target: a step must not run twice.
    if (seen.has(k.profileId)) continue;
    seen.add(k.profileId);
    const p = profiles.find((x) => x.id === k.profileId);
    out.push({
      sessionId: s.id,
      profileId: k.profileId,
      name: p?.name ?? k.profileName,
      address: `${k.username}@${k.host}:${k.port}`,
      environment: p?.environment ?? 'none',
      groupId: p?.groupId ?? null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** «Run again»: the run's servers that are connected now, and those that are not. */
export function rerunTargets(
  run: AutoRun,
  servers: readonly ServerChoice[],
): { sessionIds: string[]; missing: AutoTarget[] } {
  const sessionIds: string[] = [];
  const missing: AutoTarget[] = [];
  for (const t of run.targets) {
    const s = servers.find((x) => x.profileId === t.target.profileId);
    if (s) sessionIds.push(s.sessionId);
    else missing.push(t.target);
  }
  return { sessionIds, missing };
}

/** The run's parameter values as the run dialog's text boxes hold them. */
export function typedFromArgs(args: Partial<Record<string, AutoValue>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) if (v !== undefined) out[k] = formatValue(v);
  return out;
}

export function runCounts(run: AutoRun): { ok: number; failed: number; total: number } {
  let ok = 0;
  let failed = 0;
  for (const t of run.targets) {
    if (t.status === 'succeeded') ok++;
    else if (t.status === 'failed') failed++;
  }
  return { ok, failed, total: run.targets.length };
}

export function runDuration(run: AutoRun, now: number): number {
  return (run.finishedAt ?? now) - run.startedAt;
}

/** Whether a run touched the server (for the server section's list). */
export function runTouches(run: AutoRun, profileId: string): boolean {
  return run.targets.some((t) => t.target.profileId === profileId);
}

// ---- «save as runbook» -------------------------------------------------------------

/** A module action the user just ran, offered as a runbook step. */
export interface StepDraft {
  /** The catalog id (`services.restart`, `docker.compose_pull` …). */
  command: string;
  fields: Record<string, AutoValue>;
  /** The action ran with sudo. */
  sudo: boolean;
}

export function stepFromDraft(d: StepDraft): AutoStep {
  const fields: Record<string, AutoBinding> = {};
  for (const [k, v] of Object.entries(d.fields)) fields[k] = { type: 'value', value: v };
  return { ...newStep(d.command), fields, sudo: d.sudo };
}

/** Appends `step` to a runbook's input. */
export function withStep(input: AutoRunbookInput, step: AutoStep): AutoRunbookInput {
  return { ...input, steps: [...input.steps, step] };
}
