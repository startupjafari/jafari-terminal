import type { MessageKey } from '../../shared/i18n';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export type ServerUrl = { ok: true; url: string } | { ok: false; error: MessageKey };

/**
 * The Team Server address as typed → the URL to sign in at. The scheme
 * defaults to https; plain http is accepted for loopback only (development),
 * as the core does (docs/teams/CLIENT_IPC.md) — checked here first so the
 * person hears it before any request is made.
 */
export function parseServerUrl(text: string): ServerUrl {
  const raw = text.trim();
  if (!raw) return { ok: false, error: 'team.signIn.url.empty' };
  if (/\s/.test(raw)) return { ok: false, error: 'team.signIn.url.invalid' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: 'team.signIn.url.invalid' };
  }
  if (!url.hostname || url.username || url.password)
    return { ok: false, error: 'team.signIn.url.invalid' };
  if (url.protocol === 'http:') {
    if (!LOOPBACK.has(url.hostname)) return { ok: false, error: 'team.signIn.url.insecure' };
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'team.signIn.url.invalid' };
  }
  // As typed, minus a trailing slash: the core normalises the rest.
  return { ok: true, url: withScheme.replace(/\/+$/, '') };
}
