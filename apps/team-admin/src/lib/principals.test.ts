import { describe, expect, it } from 'vitest';

import {
  groupPrincipal,
  isValidOsUser,
  isValidPrincipal,
  knownPrincipals,
  normalizeOsUsers,
  osUserProblems,
  osUsersValid,
} from './principals';

describe('principals', () => {
  it('derives a group principal from its name', () => {
    expect(groupPrincipal('Billing team')).toBe('grp-billing-team');
    expect(groupPrincipal('  Data / ETL  ')).toBe('grp-data-etl');
    expect(groupPrincipal('Биллинг')).toBe('');
  });

  it('validates principals and OS users', () => {
    expect(isValidPrincipal('env-prod')).toBe(true);
    expect(isValidPrincipal('Env Prod')).toBe(false);
    expect(isValidPrincipal('a,b')).toBe(false);
    expect(isValidOsUser('deploy')).toBe(true);
    expect(isValidOsUser('_svc-1')).toBe(true);
    expect(isValidOsUser('1root')).toBe(false);
    expect(isValidOsUser('root user')).toBe(false);
  });

  it('lists environment principals first, then groups', () => {
    expect(knownPrincipals([{ id: 'g1', name: 'Web', principal: 'grp-web' }])).toEqual([
      'env-prod',
      'env-staging',
      'env-dev',
      'env-test',
      'grp-web',
    ]);
  });

  it('finds the problems of each row', () => {
    const rows = [
      { user: 'deploy', principals: ['env-prod'] },
      { user: '', principals: [] },
      { user: 'deploy', principals: ['env-dev'] },
      { user: 'bad name', principals: ['env-dev'] },
    ];
    expect(osUserProblems(rows, 0)).toEqual(['userDuplicate']);
    expect(osUserProblems(rows, 1)).toEqual(['userEmpty', 'noPrincipals']);
    expect(osUserProblems(rows, 3)).toEqual(['userInvalid']);
    expect(osUsersValid(rows)).toBe(false);
    expect(osUsersValid([{ user: 'deploy', principals: ['env-prod'] }])).toBe(true);
    expect(osUsersValid([])).toBe(true);
  });

  it('trims users and removes repeated principals before sending', () => {
    expect(normalizeOsUsers([{ user: ' www ', principals: ['a', 'b', 'a'] }])).toEqual([
      { user: 'www', principals: ['a', 'b'] },
    ]);
  });
});
