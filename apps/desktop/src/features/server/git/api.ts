import type {
  CiConfig,
  CiConfigInput,
  CiJob,
  CiLog,
  CiPipeline,
  CiSettings,
  GitActionResult,
  GitDiff,
  GitDiffTarget,
  GitDiscovery,
  GitFilesAction,
  GitLogPage,
  GitOverview,
  GitStashAction,
  GitSyncAction,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Git manager IPC (ТЗ §20): typed parameters only — the core builds and
 * quotes every git command (crates/jafari-core/src/remote/git). Actions take
 * `confirmed`; use them through `runConfirmed`.
 */
export const gitApi = {
  discover: (sessionId: string, extraRoots: string[] = []) =>
    call<GitDiscovery>('git_discover', { sessionId, extraRoots }),
  addRepo: (sessionId: string, path: string) => call<string[]>('git_repo_add', { sessionId, path }),
  removeRepo: (sessionId: string, path: string) =>
    call<string[]>('git_repo_remove', { sessionId, path }),
  overview: (sessionId: string, repo: string) =>
    call<GitOverview>('git_overview', { sessionId, repo }),
  log: (sessionId: string, repo: string, skip: number, limit: number, all: boolean) =>
    call<GitLogPage>('git_log', { sessionId, repo, skip, limit, all }),
  diff: (sessionId: string, repo: string, target: GitDiffTarget) =>
    call<GitDiff>('git_diff', { sessionId, repo, target }),
  files: (
    sessionId: string,
    repo: string,
    action: GitFilesAction,
    paths: string[],
    confirmed: boolean,
  ) => call<GitActionResult>('git_files', { sessionId, repo, action, paths, confirmed }),
  commit: (sessionId: string, repo: string, message: string, amend: boolean, confirmed: boolean) =>
    call<GitActionResult>('git_commit', { sessionId, repo, message, amend, confirmed }),
  sync: (
    sessionId: string,
    repo: string,
    action: GitSyncAction,
    setUpstream: [string, string] | null,
    confirmed: boolean,
  ) => call<GitActionResult>('git_sync', { sessionId, repo, action, setUpstream, confirmed }),
  checkout: (
    sessionId: string,
    repo: string,
    branch: string,
    track: string | null,
    confirmed: boolean,
  ) => call<GitActionResult>('git_checkout', { sessionId, repo, branch, track, confirmed }),
  branchCreate: (
    sessionId: string,
    repo: string,
    name: string,
    start: string | null,
    checkout: boolean,
    confirmed: boolean,
  ) =>
    call<GitActionResult>('git_branch_create', {
      sessionId,
      repo,
      name,
      start,
      checkout,
      confirmed,
    }),
  branchDelete: (sessionId: string, repo: string, name: string, confirmed: boolean) =>
    call<GitActionResult>('git_branch_delete', { sessionId, repo, name, confirmed }),
  stashPush: (
    sessionId: string,
    repo: string,
    message: string,
    untracked: boolean,
    confirmed: boolean,
  ) => call<GitActionResult>('git_stash_push', { sessionId, repo, message, untracked, confirmed }),
  stash: (
    sessionId: string,
    repo: string,
    action: GitStashAction,
    index: number,
    confirmed: boolean,
  ) => call<GitActionResult>('git_stash', { sessionId, repo, action, index, confirmed }),
};

/** CI/CD through the providers' APIs, requested by the server's curl. */
export const ciApi = {
  settings: (sessionId: string, repo: string, remoteUrl: string | null) =>
    call<CiSettings>('ci_settings', { sessionId, repo, remoteUrl }),
  save: (sessionId: string, repo: string, input: CiConfigInput) =>
    call<CiConfig>('ci_config_save', { sessionId, repo, input }),
  remove: (sessionId: string, repo: string) => call<void>('ci_config_delete', { sessionId, repo }),
  pipelines: (sessionId: string, repo: string) =>
    call<CiPipeline[]>('ci_pipelines', { sessionId, repo }),
  jobs: (sessionId: string, repo: string, pipeline: string) =>
    call<CiJob[]>('ci_jobs', { sessionId, repo, pipeline }),
  log: (sessionId: string, repo: string, pipeline: string, job: string) =>
    call<CiLog>('ci_log', { sessionId, repo, pipeline, job }),
};
