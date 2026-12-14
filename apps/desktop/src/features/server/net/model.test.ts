import { describe, expect, it } from 'vitest';
import type { DiagResult, NetSocket, NetTraffic } from '@jafari-terminal/shared-types';

import { toRequest } from './NetDiagnosticsView';
import {
  bindScope,
  bodyFormat,
  daysTone,
  filterByKind,
  formatBody,
  isSecretName,
  prettyXml,
  readQuery,
  responseCookies,
  writeQuery,
  diagSummary,
  emptySpec,
  filterSockets,
  formatMs,
  prettyBody,
  statusTone,
  trafficRates,
} from './model';
import { DEFAULT_DIAG } from './store';

const counters = (rx: number, tx: number) => ({
  rxBytes: rx,
  rxPackets: 0,
  rxErrors: 0,
  rxDropped: 0,
  txBytes: tx,
  txPackets: 0,
  txErrors: 0,
  txDropped: 0,
});

const traffic = (at: number, rx: number, tx: number): NetTraffic => ({
  at,
  interfaces: [{ name: 'eth0', counters: counters(rx, tx) }],
});

const socket = (over: Partial<NetSocket>): NetSocket => ({
  protocol: 'tcp',
  ipv6: false,
  state: 'LISTEN',
  localAddress: '0.0.0.0',
  localPort: 22,
  remoteAddress: '0.0.0.0',
  remotePort: null,
  recvQ: 0,
  sendQ: 0,
  processes: [{ pid: 812, name: 'sshd' }],
  ...over,
});

describe('network model', () => {
  it('turns two counter samples into rates, none after a reset or a long gap', () => {
    expect(trafficRates(null, traffic(1000, 10, 10)).eth0).toBeNull();
    expect(trafficRates(traffic(0, 1000, 0), traffic(2000, 3000, 4000)).eth0).toEqual({
      rx: 1000,
      tx: 2000,
    });
    expect(trafficRates(traffic(0, 5000, 0), traffic(1000, 10, 0)).eth0).toBeNull();
    expect(trafficRates(traffic(0, 0, 0), traffic(200_000, 10, 0)).eth0).toBeNull();
  });

  it('formats times', () => {
    expect(formatMs(null)).toBe('—');
    expect(formatMs(0.42)).toBe('0.42 ms');
    expect(formatMs(4.25)).toBe('4.3 ms');
    expect(formatMs(120.4)).toBe('120 ms');
    expect(formatMs(1500)).toBe('1.50 s');
  });

  it('pretty-prints JSON bodies only', () => {
    expect(prettyBody('{"a":1}', 'application/json')).toBe('{\n  "a": 1\n}');
    expect(prettyBody('{broken', 'application/json')).toBe('{broken');
    expect(prettyBody('<a/>', 'text/xml')).toBe('<a/>');
  });

  it('colours statuses and certificate ages', () => {
    expect(statusTone(204)).toBe('ok');
    expect(statusTone(404)).toBe('warn');
    expect(statusTone(503)).toBe('crit');
    expect(statusTone(null)).toBe('crit');
    expect(daysTone(-1)).toBe('crit');
    expect(daysTone(5)).toBe('warn');
    expect(daysTone(90)).toBe('ok');
  });

  it('filters sockets by port, address, process and PID', () => {
    const list = [
      socket({}),
      socket({ localPort: 5432, processes: [{ pid: 900, name: 'postgres' }] }),
      socket({ localAddress: '127.0.0.53', localPort: 53, protocol: 'udp', processes: [] }),
    ];
    expect(filterSockets(list, '22')).toHaveLength(1);
    expect(filterSockets(list, 'postgres')[0]!.localPort).toBe(5432);
    expect(filterSockets(list, '900')).toHaveLength(1);
    expect(filterSockets(list, '127.0.0.53')).toHaveLength(1);
    expect(filterSockets(list, '')).toHaveLength(3);
  });

  it('builds diagnostic requests from the form', () => {
    expect(toRequest({ ...DEFAULT_DIAG, tool: 'ping', host: ' example.com ' })).toEqual({
      tool: 'ping',
      host: 'example.com',
      count: 4,
    });
    expect(
      toRequest({
        ...DEFAULT_DIAG,
        tool: 'dns',
        dnsName: 'example.com',
        dnsType: 'MX',
        dnsServer: '',
      }),
    ).toEqual({ tool: 'dns', name: 'example.com', recordType: 'MX', server: null });
    expect(toRequest({ ...DEFAULT_DIAG, tool: 'tls', host: 'h', tlsPort: 8443 })).toEqual({
      tool: 'tls',
      host: 'h',
      port: 8443,
      serverName: null,
    });
  });

  it('summarizes a check for the history', () => {
    const base: DiagResult = {
      id: '1',
      request: { tool: 'ping', host: 'h', count: 2 },
      source: 'local',
      server: null,
      startedAt: 0,
      durationMs: 10,
      toolUsed: 'ping',
      failure: null,
      ping: {
        address: '203.0.113.1',
        transmitted: 2,
        received: 2,
        lossPercent: 0,
        minMs: 1,
        avgMs: 1.5,
        maxMs: 2,
        replies: [],
      },
      trace: null,
      dns: null,
      ports: null,
      route: null,
      tls: null,
      raw: '',
    };
    expect(diagSummary(base)).toBe('2/2 ответов, ср. 1.5 ms');
    expect(diagSummary({ ...base, failure: { code: 'dns', message: 'x' } })).toBe(
      'Имя не найдено (DNS)',
    );
  });

  it('starts a request with safe defaults', () => {
    const s = emptySpec();
    expect(s.verifyTls).toBe(true);
    expect(s.method).toBe('GET');
    expect(s.timeoutMs).toBe(30_000);
  });

  it('tells all-interface and loopback bindings apart (never «from the Internet»)', () => {
    expect(bindScope('0.0.0.0')).toBe('all');
    expect(bindScope('*')).toBe('all');
    expect(bindScope('::')).toBe('all');
    expect(bindScope('[::]')).toBe('all');
    expect(bindScope('127.0.0.53')).toBe('loopback');
    expect(bindScope('::1')).toBe('loopback');
    expect(bindScope('fe80::1%eth0')).toBe('specific');
    expect(bindScope('192.0.2.5')).toBe('specific');
  });

  it('filters listening sockets and open connections', () => {
    const list = [
      socket({ state: 'LISTEN' }),
      socket({ protocol: 'udp', state: 'UNCONN', localPort: 53 }),
      socket({ state: 'ESTAB', remoteAddress: '198.51.100.2', remotePort: 51000 }),
      socket({ state: 'ESTABLISHED', remoteAddress: '198.51.100.3', remotePort: 51001 }),
      socket({ state: 'TIME-WAIT' }),
    ];
    expect(filterByKind(list, 'listening')).toHaveLength(2);
    expect(filterByKind(list, 'established')).toHaveLength(2);
    expect(filterByKind(list, 'all')).toHaveLength(5);
  });

  it('reads and rewrites the query of a URL, keeping the fragment', () => {
    expect(readQuery('https://x/a?q=a%20b&flag&n=1#top')).toEqual([
      { name: 'q', value: 'a b' },
      { name: 'flag', value: '' },
      { name: 'n', value: '1' },
    ]);
    expect(readQuery('https://x/a')).toEqual([]);
    expect(
      writeQuery('https://x/a?old=1#top', [
        { name: 'q', value: 'a b' },
        { name: '', value: 'dropped' },
        { name: 'flag', value: '' },
      ]),
    ).toBe('https://x/a?q=a%20b&flag#top');
    expect(writeQuery('https://x/a?old=1', [])).toBe('https://x/a');
  });

  it('lists the cookies the server set', () => {
    expect(
      responseCookies([
        { name: 'Set-Cookie', value: 'sid=abc; Path=/; HttpOnly' },
        { name: 'content-type', value: 'text/html' },
      ]),
    ).toEqual([{ name: 'sid', value: 'abc', attributes: ['Path=/', 'HttpOnly'] }]);
  });

  it('formats JSON and XML/SOAP bodies, leaves text alone', () => {
    expect(bodyFormat('{"a":1}', null)).toBe('json');
    expect(bodyFormat('<a/>', 'application/soap+xml')).toBe('xml');
    expect(bodyFormat('<html></html>', 'text/html')).toBe('text');
    expect(bodyFormat('hello', 'text/plain')).toBe('text');
    expect(prettyXml('<a><b>1</b><c/></a>')).toBe('<a>\n  <b>1</b>\n  <c/>\n</a>');
    expect(prettyXml('<a><b>')).toBe('<a><b>');
    expect(formatBody('plain', 'text/plain')).toBe('plain');
    expect(formatBody('{"a":1}', 'application/json')).toBe('{\n  "a": 1\n}');
  });

  it('recognizes credential-like field names like the core does', () => {
    for (const n of [
      'password',
      'Password',
      'new-password',
      'client_secret',
      'access_token',
      'apiKey',
      'api_key',
    ]) {
      expect(isSecretName(n)).toBe(true);
    }
    expect(isSecretName('apikey')).toBe(true);
    expect(isSecretName('username')).toBe(false);
    expect(isSecretName('q')).toBe(false);
  });
});
