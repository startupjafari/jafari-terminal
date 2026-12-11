import type { Environment, OsUser, ServerGroup } from '@jafari-terminal/shared-types/team';

/** Same mapping as `Environment::principal` in jafari-team-proto. */
export const ENV_PRINCIPAL: Record<Environment, string> = {
  production: 'env-prod',
  staging: 'env-staging',
  development: 'env-dev',
  testing: 'env-test',
};

export const ENVIRONMENTS: readonly Environment[] = [
  'production',
  'staging',
  'development',
  'testing',
];

/** What OpenSSH accepts as a principal in AuthorizedPrincipalsFile, kept strict. */
const PRINCIPAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** POSIX-style login name, within what the server accepts (`policy::valid_name`, ≤ 32). */
const OS_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function isValidPrincipal(value: string): boolean {
  return PRINCIPAL_RE.test(value);
}

export function isValidOsUser(value: string): boolean {
  return OS_USER_RE.test(value);
}

/** «Billing team» → `grp-billing-team`. */
export function groupPrincipal(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // The server's `policy::slug` keeps at most 32 characters.
  const cut = slug.slice(0, 32).replace(/-+$/, '');
  return cut ? `grp-${cut}` : '';
}

/** Principals an admin can pick from: every environment and every group. */
export function knownPrincipals(groups: readonly ServerGroup[]): string[] {
  return [...ENVIRONMENTS.map((e) => ENV_PRINCIPAL[e]), ...groups.map((g) => g.principal)];
}

export type OsUserProblem = 'userEmpty' | 'userInvalid' | 'userDuplicate' | 'noPrincipals';

/** Problems of one row of the editor, given all rows (for duplicates). */
export function osUserProblems(rows: readonly OsUser[], index: number): OsUserProblem[] {
  const row = rows[index];
  if (!row) return [];
  const problems: OsUserProblem[] = [];
  const user = row.user.trim();
  if (!user) problems.push('userEmpty');
  else if (!isValidOsUser(user)) problems.push('userInvalid');
  else if (rows.some((r, i) => i !== index && r.user.trim() === user)) {
    problems.push('userDuplicate');
  }
  if (row.principals.length === 0) problems.push('noPrincipals');
  return problems;
}

export function osUsersValid(rows: readonly OsUser[]): boolean {
  return rows.every((_, i) => osUserProblems(rows, i).length === 0);
}

/** Trimmed copy ready to send. */
export function normalizeOsUsers(rows: readonly OsUser[]): OsUser[] {
  return rows.map((r) => ({ user: r.user.trim(), principals: [...new Set(r.principals)] }));
}
