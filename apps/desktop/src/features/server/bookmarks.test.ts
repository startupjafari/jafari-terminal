import { beforeEach, describe, expect, it } from 'vitest';

import { cleanBookmarks, MAX_BOOKMARKS, useBookmarks } from './bookmarks';

describe('folder bookmarks', () => {
  beforeEach(() => {
    localStorage.clear();
    useBookmarks.setState({ byProfile: {} });
  });

  it('toggles a folder per server and keeps it between runs', () => {
    useBookmarks.getState().toggle('p1', '/etc/nginx');
    useBookmarks.getState().toggle('p2', '/var/log');
    expect(useBookmarks.getState().byProfile).toEqual({ p1: ['/etc/nginx'], p2: ['/var/log'] });
    expect(JSON.parse(localStorage.getItem('jafari-terminal.server.bookmarks')!)).toEqual({
      p1: ['/etc/nginx'],
      p2: ['/var/log'],
    });
    useBookmarks.getState().toggle('p1', '/etc/nginx');
    expect(useBookmarks.getState().byProfile.p1).toBeUndefined();
  });

  it('drops what is not an absolute path, duplicates and the overflow', () => {
    expect(
      cleanBookmarks({
        p1: ['/a', '/a', 'relative', 5, '/b\nc', '/c'],
        p2: 'nope',
        p3: Array.from({ length: MAX_BOOKMARKS + 5 }, (_, i) => `/d${i}`),
      }),
    ).toEqual({
      p1: ['/a', '/c'],
      p3: Array.from({ length: MAX_BOOKMARKS }, (_, i) => `/d${i}`),
    });
    expect(cleanBookmarks('garbage')).toEqual({});
  });
});
