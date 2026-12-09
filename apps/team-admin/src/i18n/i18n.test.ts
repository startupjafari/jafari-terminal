import { describe, expect, it } from 'vitest';

import { en } from './en';
import { setLocale, t } from './index';
import { ru } from './ru';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('i18n catalogs', () => {
  it('have the same keys in Russian and English', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
  });

  it('use the same placeholders in both languages', () => {
    for (const key of Object.keys(ru) as (keyof typeof ru)[]) {
      expect(placeholders(en[key]), key).toEqual(placeholders(ru[key]));
    }
  });

  it('have no empty strings', () => {
    for (const catalog of [ru, en]) {
      for (const [key, value] of Object.entries(catalog)) expect(value.trim(), key).not.toBe('');
    }
  });

  it('fills placeholders and switches language', () => {
    expect(t('time.minutesAgo', { n: 5 })).toBe('5 min ago');
    setLocale('ru');
    expect(t('time.minutesAgo', { n: 5 })).toBe('5 мин назад');
  });
});
