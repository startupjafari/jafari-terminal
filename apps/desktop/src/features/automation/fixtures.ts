import type {
  AutoCommand,
  AutoPlan,
  AutoRun,
  AutoRunbook,
  SessionInfo,
  SshProfile,
} from '@jafari-terminal/shared-types';

/** Test data of the automation UI, shaped as the Rust core sends it. */

export function sshSession(id: string, profileId: string, createdAt = 1): SessionInfo {
  return {
    id,
    kind: {
      type: 'ssh',
      profileId,
      profileName: profileId,
      host: `${profileId}.example`,
      port: 22,
      username: 'deploy',
      viaJump: false,
    },
    title: profileId,
    state: 'connected',
    createdAt,
  } as unknown as SessionInfo;
}

export function profile(id: string, environment: SshProfile['environment'] = 'none'): SshProfile {
  return { id, name: id, environment, groupId: null } as unknown as SshProfile;
}

export const CATALOG: AutoCommand[] = [
  {
    command: 'services.restart',
    label: 'Restart service',
    module: 'services',
    kind: 'action',
    danger: 'caution',
    local: false,
    fields: [{ name: 'unit', required: true, kind: { type: 'text' }, default: null }],
    facts: [],
  },
  {
    command: 'services.detail',
    label: 'Service detail',
    module: 'services',
    kind: 'read',
    danger: 'safe',
    local: false,
    fields: [{ name: 'unit', required: true, kind: { type: 'text' }, default: null }],
    facts: [
      { name: 'activeState', kind: 'text' },
      { name: 'running', kind: 'bool' },
    ],
  },
] as unknown as AutoCommand[];

export function runbook(over: Partial<AutoRunbook> = {}): AutoRunbook {
  return {
    id: 'rb1',
    name: 'Deploy',
    description: '',
    params: [{ name: 'unit', label: 'Unit', kind: 'text', default: null }],
    steps: [
      {
        id: 'a',
        command: 'services.restart',
        fields: { unit: { type: 'param', name: 'unit' } },
        sudo: true,
        when: { type: 'always' },
        expect: null,
        continueOnFailure: false,
        note: '',
      },
    ],
    parallel: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

export function plan(over: Partial<AutoPlan> = {}): AutoPlan {
  return {
    id: 'plan1',
    runbookId: 'rb1',
    runbookName: 'Deploy',
    params: { unit: 'nginx.service' },
    parallel: 1,
    targets: [
      {
        target: {
          sessionId: 's1',
          profileId: 'prod',
          profileName: 'prod',
          address: 'deploy@prod.example:22',
          environment: 'production',
        },
        sudo: 'nonInteractive',
        steps: [
          {
            index: 0,
            stepId: 'a',
            command: 'services.restart',
            resolved: 'services.restart',
            label: 'Restart service',
            kind: 'action',
            danger: 'caution',
            preview: 'systemctl --no-ask-password restart nginx.service',
            sudo: true,
            needsConfirmation: true,
            when: { type: 'always' },
            warning: null,
            error: null,
          },
        ],
        error: null,
      },
    ],
    needsConfirmation: true,
    mustType: null,
    runnable: true,
    expiresAt: Date.now() + 600_000,
    ...over,
  } as unknown as AutoPlan;
}

export function run(over: Partial<AutoRun> = {}): AutoRun {
  return {
    id: 'run1',
    runbookId: 'rb1',
    runbookName: 'Deploy',
    params: { unit: 'nginx.service' },
    parallel: 1,
    startedAt: 1_000,
    finishedAt: 4_000,
    status: 'failed',
    targets: [
      {
        target: {
          sessionId: 's1',
          profileId: 'prod',
          profileName: 'prod',
          address: 'deploy@prod.example:22',
          environment: 'production',
        },
        status: 'failed',
        sudo: 'nonInteractive',
        steps: [
          {
            index: 0,
            stepId: 'a',
            command: 'services.restart',
            resolved: 'services.restart',
            status: 'failed',
            reason: 'error',
            exitCode: 1,
            message: 'Job for nginx.service failed',
            needsRoot: false,
            facts: [{ name: 'ok', value: false }],
            durationMs: 1200,
          },
        ],
      },
      {
        target: {
          sessionId: 's2',
          profileId: 'stage',
          profileName: 'stage',
          address: 'deploy@stage.example:22',
          environment: 'staging',
        },
        status: 'succeeded',
        sudo: 'none',
        steps: [],
      },
    ],
    ...over,
  } as unknown as AutoRun;
}
