import type {
  DiagResult,
  HttpSpec,
  NetFailure,
  NetSocket,
  NetTraffic,
} from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../../shared/i18n';
import { TONE_CLASS } from '../../metrics/chips';
import { DASH } from '../../metrics/format';

/** A fresh request (the core's defaults). */
export function emptySpec(): HttpSpec {
  return {
    method: 'GET',
    url: '',
    headers: [],
    body: { kind: 'none', text: '', contentType: null, fields: [] },
    auth: { kind: 'none', token: '', username: '', password: '' },
    timeoutMs: 30_000,
    followRedirects: true,
    verifyTls: true,
    clientCert: null,
    clientKey: null,
    keyPassphrase: '',
    proxy: null,
  };
}

/** Bytes per second per interface between two counter samples (null: no rate). */
export function trafficRates(
  prev: NetTraffic | null,
  cur: NetTraffic,
): Record<string, { rx: number; tx: number } | null> {
  const out: Record<string, { rx: number; tx: number } | null> = {};
  const ms = prev ? cur.at - prev.at : 0;
  for (const i of cur.interfaces) {
    const p = prev?.interfaces.find((x) => x.name === i.name);
    if (!p || ms <= 0 || ms > 90_000) {
      out[i.name] = null;
      continue;
    }
    const rx = i.counters.rxBytes - p.counters.rxBytes;
    const tx = i.counters.txBytes - p.counters.txBytes;
    // A counter reset (reboot, driver reload) gives no rate.
    out[i.name] = rx < 0 || tx < 0 ? null : { rx: (rx * 1000) / ms, tx: (tx * 1000) / ms };
  }
  return out;
}

/** `12.3 ms`, `1.24 s`. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return DASH;
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/** JSON pretty-printed when it parses; anything else as received. */
export function prettyBody(body: string, contentType: string | null): string {
  const t = body.trim();
  const looksJson =
    (contentType ?? '').toLowerCase().includes('json') || t.startsWith('{') || t.startsWith('[');
  if (!looksJson || t.length > 2_000_000) return body;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return body;
  }
}

export type Tone = 'ok' | 'warn' | 'crit' | 'none';

export function statusTone(status: number | null): Tone {
  if (status === null) return 'crit';
  if (status < 300) return 'ok';
  if (status < 400) return 'none';
  if (status < 500) return 'warn';
  return 'crit';
}

export function daysTone(days: number): Tone {
  if (days < 0) return 'crit';
  if (days < 14) return 'warn';
  return 'ok';
}

export const TONE_TEXT: Record<Tone, string> = {
  ok: TONE_CLASS.ok,
  warn: TONE_CLASS.warn,
  crit: TONE_CLASS.crit,
  none: TONE_CLASS.none,
};

/** Sockets matching a free-text filter (port, address, process, PID, state). */
export function filterSockets(sockets: readonly NetSocket[], query: string): NetSocket[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...sockets];
  return sockets.filter((s) => {
    if (String(s.localPort ?? '') === q || String(s.remotePort ?? '') === q) return true;
    const hay = [
      s.protocol,
      s.state,
      s.localAddress,
      s.remoteAddress,
      `${s.localAddress}:${s.localPort ?? ''}`,
      ...s.processes.flatMap((p) => [p.name, String(p.pid)]),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

const FAILURE_KEYS: Record<string, MessageKey> = {
  dns: 'net.fail.dns',
  refused: 'net.fail.refused',
  timeout: 'net.fail.timeout',
  unreachable: 'net.fail.unreachable',
  tls: 'net.fail.tls',
  proxy: 'net.fail.proxy',
  protocol: 'net.fail.protocol',
  reset: 'net.fail.reset',
  io: 'net.fail.io',
  permission: 'net.fail.permission',
  missing_tool: 'net.fail.missingTool',
};

/** The kind of failure in words (the message itself is shown below it). */
export function failureTitle(f: NetFailure): string {
  const key = FAILURE_KEYS[f.code];
  return key ? t(key) : t('net.fail.failed');
}

/** One line for the history list. */
export function diagSummary(r: DiagResult): string {
  if (r.failure) return failureTitle(r.failure);
  if (r.ping)
    return t('net.sum.ping', {
      received: r.ping.received,
      sent: r.ping.transmitted,
      avg: formatMs(r.ping.avgMs),
    });
  if (r.trace) return t('net.sum.trace', { hops: r.trace.hops.length });
  if (r.dns) return t('net.sum.dns', { status: r.dns.status, n: r.dns.answers.length });
  if (r.ports) return t('net.sum.ports', { open: r.ports.open, n: r.ports.probes.length });
  if (r.route) return r.route.route ?? r.route.dev ?? DASH;
  if (r.tls)
    return r.tls.verified
      ? t('net.sum.tlsOk', { protocol: r.tls.protocol ?? DASH })
      : t('net.sum.tlsBad');
  return DASH;
}

/** Days until a Unix-seconds date. */
export function daysLeft(unixSecs: number, now = Date.now()): number {
  return Math.floor((unixSecs * 1000 - now) / 86_400_000);
}

export function formatDate(unixSecs: number): string {
  return new Date(unixSecs * 1000).toLocaleDateString();
}

// ── ui3-net ──

/** How a socket's local address is bound (ТЗ §26). */
export type BindScope = 'all' | 'loopback' | 'specific';

const ANY_ADDRESSES = new Set(['0.0.0.0', '*', '::', '[::]', '::0', '0:0:0:0:0:0:0:0']);

/**
 * `all` — listens on every interface (0.0.0.0, ::, *); this is NOT «reachable from
 * the Internet»: a firewall, NAT or a private network decide that. `loopback` — only
 * this machine (127.0.0.0/8, ::1).
 */
export function bindScope(address: string): BindScope {
  const a = address.trim().replace(/%.*$/, '').toLowerCase();
  if (ANY_ADDRESSES.has(a)) return 'all';
  if (a.startsWith('127.') || a === '::1' || a === '[::1]' || a === 'localhost') return 'loopback';
  if (a.startsWith('::ffff:127.')) return 'loopback';
  return 'specific';
}

/** Which sockets the port list shows. */
export type PortFilter = 'listening' | 'established' | 'all';

/** A socket waiting for connections (TCP LISTEN, or an unconnected UDP socket). */
export function isListening(s: NetSocket): boolean {
  const st = s.state.toUpperCase();
  return st === 'LISTEN' || st === 'LISTENING' || (s.protocol === 'udp' && st === 'UNCONN');
}

/** An open connection (ss `ESTAB`, netstat `ESTABLISHED`). */
export function isEstablished(s: NetSocket): boolean {
  const st = s.state.toUpperCase();
  return st === 'ESTAB' || st === 'ESTABLISHED';
}

export function filterByKind(sockets: readonly NetSocket[], f: PortFilter): NetSocket[] {
  if (f === 'listening') return sockets.filter(isListening);
  if (f === 'established') return sockets.filter(isEstablished);
  return [...sockets];
}

/** `host:port`, IPv6 in brackets. */
export function endpoint(a: string, p: number | null): string {
  return p === null ? a : a.includes(':') ? `[${a}]:${p}` : `${a}:${p}`;
}

/** One query parameter of the URL (the Query tab). */
export interface QueryParam {
  name: string;
  value: string;
}

/** The query parameters of `url`, in order (an unparsable URL: none). */
export function readQuery(url: string): QueryParam[] {
  const q = url.indexOf('?');
  if (q < 0) return [];
  const end = url.indexOf('#', q);
  const query = url.slice(q + 1, end < 0 ? undefined : end);
  if (!query) return [];
  return query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const dec = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, ' '));
      } catch {
        return s;
      }
    };
    return eq < 0
      ? { name: dec(pair), value: '' }
      : { name: dec(pair.slice(0, eq)), value: dec(pair.slice(eq + 1)) };
  });
}

/** `url` with its query replaced by `params` (empty names dropped; the fragment kept). */
export function writeQuery(url: string, params: readonly QueryParam[]): string {
  const hash = url.indexOf('#');
  const fragment = hash < 0 ? '' : url.slice(hash);
  const noHash = hash < 0 ? url : url.slice(0, hash);
  const q = noHash.indexOf('?');
  const base = q < 0 ? noHash : noHash.slice(0, q);
  const query = params
    .filter((p) => p.name !== '')
    .map((p) =>
      p.value === ''
        ? encodeURIComponent(p.name)
        : `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value)}`,
    )
    .join('&');
  return `${base}${query ? `?${query}` : ''}${fragment}`;
}

/** A cookie the server set (`Set-Cookie`), its attributes as written. */
export interface ResponseCookie {
  name: string;
  value: string;
  attributes: string[];
}

export function responseCookies(
  headers: readonly { name: string; value: string }[],
): ResponseCookie[] {
  return headers
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => {
      const [pair = '', ...attrs] = h.value.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      return {
        name: eq < 0 ? pair : pair.slice(0, eq),
        value: eq < 0 ? '' : pair.slice(eq + 1),
        attributes: attrs.filter(Boolean),
      };
    });
}

/** The body's format for display. */
export type BodyFormat = 'json' | 'xml' | 'text';

export function bodyFormat(body: string, contentType: string | null): BodyFormat {
  const ct = (contentType ?? '').toLowerCase();
  const head = body.trimStart().slice(0, 1);
  if (ct.includes('json') || (!ct && (head === '{' || head === '['))) return 'json';
  if (ct.includes('xml') || ct.includes('soap') || (!ct.includes('html') && head === '<'))
    return 'xml';
  return 'text';
}

/**
 * XML (and SOAP) indented two spaces per level; anything that does not look like
 * well-formed tags is returned as received. Text nodes and CDATA are kept verbatim.
 */
export function prettyXml(body: string): string {
  const src = body.trim();
  if (!src.startsWith('<') || src.length > 2_000_000) return body;
  const tokens = src.match(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<[^>]+>|[^<]+/g);
  if (!tokens) return body;
  const out: string[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const pad = '  '.repeat(Math.max(0, depth));
    if (/^<\//.test(tok)) {
      depth--;
      out.push('  '.repeat(Math.max(0, depth)) + tok);
    } else if (/^<[^!?][^>]*[^/]>$|^<[a-zA-Z]>$/.test(tok)) {
      // <a>text</a> stays on one line.
      const text = tokens[i + 1];
      const close = tokens[i + 2];
      if (text && !text.startsWith('<') && close && /^<\//.test(close)) {
        out.push(pad + tok + text.trim() + close);
        i += 2;
      } else {
        out.push(pad + tok);
        depth++;
      }
    } else if (tok.startsWith('<')) {
      out.push(pad + tok);
    } else if (tok.trim()) {
      out.push(pad + tok.trim());
    }
  }
  return depth === 0 ? out.join('\n') : body;
}

/** The body for reading: JSON and XML/SOAP indented, text as received. */
export function formatBody(body: string, contentType: string | null): string {
  const f = bodyFormat(body, contentType);
  if (f === 'json') return prettyBody(body, contentType ?? 'application/json');
  if (f === 'xml') return prettyXml(body);
  return body;
}

const SECRET_NAMES = new Set([
  'password',
  'passwd',
  'pass',
  'pwd',
  'passphrase',
  'secret',
  'client_secret',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'api_key',
  'apikey',
  'private_key',
]);

/**
 * A form field / JSON key that holds a credential — the same rule as the core's
 * `is_secret_name` (crates/jafari-core/src/remote/net/store.rs), which strips them
 * from the history and keeps them in the secret store for saved requests.
 */
export function isSecretName(name: string): boolean {
  const n = name.trim().toLowerCase().replace(/-/g, '_');
  return (
    SECRET_NAMES.has(n) ||
    n.endsWith('password') ||
    n.endsWith('passwd') ||
    n.endsWith('_token') ||
    n.endsWith('_secret') ||
    n.endsWith('_api_key')
  );
}
// ── end ui3-net ──
