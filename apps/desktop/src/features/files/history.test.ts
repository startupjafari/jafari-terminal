import { describe, expect, it } from 'vitest';

import { childPath, emptyHistory, HISTORY_LIMIT, stepBack, stepForward, visit } from './history';

describe('panel history', () => {
  it('visits go back and forward; a new visit drops the forward list', () => {
    let h = visit(emptyHistory(), '/a');
    expect(h).toEqual({ back: [], forward: [], at: '/a' });
    h = visit(visit(h, '/b'), '/c');
    expect(h.back).toEqual(['/a', '/b']);
    h = stepBack(h);
    expect(h).toEqual({ back: ['/a'], forward: ['/c'], at: '/b' });
    // Arriving where the step went is not a new visit.
    expect(visit(h, '/b')).toBe(h);
    h = stepForward(h);
    expect(h).toEqual({ back: ['/a', '/b'], forward: [], at: '/c' });
    h = visit(stepBack(h), '/x');
    expect(h).toEqual({ back: ['/a', '/b'], forward: [], at: '/x' });
    expect(stepForward(h)).toBe(h);
    expect(stepBack(emptyHistory('/'))).toEqual(emptyHistory('/'));
  });

  it('keeps a bounded number of folders behind', () => {
    let h = emptyHistory('/0');
    for (let i = 1; i <= HISTORY_LIMIT + 10; i++) h = visit(h, `/${i}`);
    expect(h.back).toHaveLength(HISTORY_LIMIT);
    expect(h.back[0]).toBe('/10');
  });

  it('joins a name to a folder in the side’s own syntax', () => {
    expect(childPath('remote', '/srv', 'a.txt')).toBe('/srv/a.txt');
    expect(childPath('remote', '/', 'a.txt')).toBe('/a.txt');
    expect(childPath('local', 'C:\\Users\\me', 'a.txt')).toBe('C:\\Users\\me\\a.txt');
    expect(childPath('local', 'C:\\', 'a.txt')).toBe('C:\\a.txt');
    expect(childPath('local', '/home/me', 'a.txt')).toBe('/home/me/a.txt');
  });
});
