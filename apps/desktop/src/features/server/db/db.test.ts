import { describe, expect, it } from 'vitest';
import type { DbResultSet } from '@jafari-terminal/shared-types';

import { describeDbError } from './errors';
import { toCsv, toJson } from './ResultTable';

const RS: DbResultSet = {
  columns: ['id', 'name', 'note'],
  rows: [
    ['1', 'Ann', null],
    ['2', 'Bo "B", Jr', 'two\nlines'],
  ],
  rowCount: 2,
  truncated: false,
};

describe('result export', () => {
  it('writes RFC 4180 CSV: quotes, separators and newlines escaped, NULL empty', () => {
    expect(toCsv(RS)).toBe('id,name,note\r\n1,Ann,\r\n2,"Bo ""B"", Jr","two\nlines"\r\n');
  });

  it('writes JSON objects keyed by column, NULL kept as null', () => {
    expect(JSON.parse(toJson(RS))).toEqual([
      { id: '1', name: 'Ann', note: null },
      { id: '2', name: 'Bo "B", Jr', note: 'two\nlines' },
    ]);
  });
});

describe('database errors', () => {
  it('explains known codes and keeps the server words', () => {
    const text = describeDbError({
      code: 'db.auth_failed',
      message: 'password authentication failed for user "app"',
    });
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('password authentication failed');
  });

  it('shows a plain database failure as the server put it', () => {
    expect(
      describeDbError({ code: 'db.failed', message: 'ERROR: relation "x" does not exist' }),
    ).toBe('ERROR: relation "x" does not exist');
  });
});
