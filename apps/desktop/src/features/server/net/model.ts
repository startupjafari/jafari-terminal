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
