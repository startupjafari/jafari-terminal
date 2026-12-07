import { en } from './en';
import { ru, type MessageKey } from './ru';

export type { MessageKey };
export type Locale = 'ru' | 'en';

const CATALOGS: Record<Locale, Record<MessageKey, string>> = { ru, en };

/**
 * The interface language. Russian until the app gets a language setting:
 * the rest of the UI is Russian, and a half-English window would be worse
 * than none. `setLocale` is the switch a future setting will call.
 */
let locale: Locale = 'ru';

export function setLocale(next: Locale) {
  locale = next;
}

export function getLocale(): Locale {
  return locale;
}

/** The string for `key`, with `{name}` placeholders filled from `vars`. */
export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const text = CATALOGS[locale][key] ?? ru[key];
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}
