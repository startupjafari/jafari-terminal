import { en } from './en';
import { kk } from './kk';
import { ru, type MessageKey } from './ru';

export type { MessageKey };
export type Locale = 'ru' | 'kk' | 'en';

export const LOCALES: readonly Locale[] = ['ru', 'kk', 'en'];
export const LOCALE_STORAGE_KEY = 'jafari-team-admin.locale';

const CATALOGS: Record<Locale, Record<MessageKey, string>> = { ru, kk, en };

/**
 * Same approach as the desktop app (apps/desktop/src/shared/i18n): flat keys,
 * the Russian catalog is the source of the key type, `t(key, vars)` fills
 * `{name}` placeholders. Unlike the desktop app the admin has a language
 * switch, so the locale is observable (`subscribeLocale`).
 */
let locale: Locale = 'ru';
const listeners = new Set<() => void>();

export function detectLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'ru' || saved === 'kk' || saved === 'en') return saved;
  } catch {
    // Storage unavailable: fall through to the browser language.
  }
  const lang = typeof navigator === 'undefined' ? 'ru' : navigator.language.toLowerCase();
  if (lang.startsWith('ru')) return 'ru';
  if (lang.startsWith('kk')) return 'kk';
  return 'en';
}

export function setLocale(next: Locale, persist = false) {
  locale = next;
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  if (persist) {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Not persisted; the choice lasts until reload.
    }
  }
  listeners.forEach((fn) => fn());
}

export function getLocale(): Locale {
  return locale;
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The string for `key`, with `{name}` placeholders filled from `vars`. */
export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const text = CATALOGS[locale][key] ?? ru[key];
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

/** Whether `key` exists (for strings looked up by a server-provided code). */
export function hasMessage(key: string): key is MessageKey {
  return key in ru;
}

/** «a, b and c» in the current language. */
export function joinList(items: string[], type: 'conjunction' | 'disjunction' = 'conjunction') {
  return new Intl.ListFormat(locale, { style: 'long', type }).format(items);
}
