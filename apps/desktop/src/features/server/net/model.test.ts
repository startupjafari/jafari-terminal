import { describe, expect, it } from 'vitest';
import type { DiagResult, NetSocket, NetTraffic } from '@jafari-terminal/shared-types';

import { toRequest } from './NetDiagnosticsView';
import {
  daysTone,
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
        address: '1.1.1.1',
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
});
