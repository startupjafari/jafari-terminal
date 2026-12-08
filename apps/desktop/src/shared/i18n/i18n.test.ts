import { afterEach, describe, expect, it } from 'vitest';

import { en } from './en';
import { getLocale, setLocale, t } from './index';
import { ru } from './ru';

describe('i18n', () => {
  afterEach(() => setLocale('ru'));

  it('is Russian by default and fills placeholders', () => {
    expect(getLocale()).toBe('ru');
    expect(t('section.overview')).toBe('Обзор');
    expect(t('ops.activeCount', { count: 3 })).toBe('Операции: 3');
    // An unknown placeholder stays visible instead of turning into "undefined".
    expect(t('ops.activeCount')).toBe('Операции: {count}');
  });

  it('switches to English', () => {
    setLocale('en');
    expect(t('section.overview')).toBe('Overview');
  });

  it('has every key in every catalog, none empty', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
    for (const [k, v] of [...Object.entries(ru), ...Object.entries(en)])
      expect(v.trim(), k).not.toBe('');
  });
});
