import { describe, expect, it } from 'vitest';
import type {
  FirewallRule,
  FirewallRules,
  RuleSpec,
  SshContext,
} from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { describeRule, effectOf, sourceCovers, sshTouch, sshWarning } from './model';

const SSH: SshContext = { clientIp: '203.0.113.7', serverIp: '198.51.100.1', serverPort: 22 };

const rule = (over: Partial<FirewallRule> = {}): FirewallRule => ({
  id: '1',
  position: 1,
  direction: 'in',
  action: 'allow',
  actionDetail: null,
  protocol: 'tcp',
  ports: '22',
  source: null,
  destination: null,
  interface: null,
  family: null,
  table: null,
  chain: null,
  zone: null,
  comment: null,
  raw: '[ 1] 22/tcp ALLOW IN Anywhere',
  editable: true,
  establishedOnly: false,
  ...over,
});

const rules = (over: Partial<FirewallRules> = {}): FirewallRules => ({
  backend: 'ufw',
  enabled: false,
  policies: [{ name: 'incoming', direction: 'in', policy: 'deny' }],
  rules: [],
  targets: [],
  defaultZone: null,
  logging: null,
  raw: '',
  truncated: false,
  readAt: 0,
  ...over,
});

const spec = (over: Partial<RuleSpec> = {}): RuleSpec => ({
  direction: 'in',
  action: 'deny',
  protocol: 'tcp',
  ports: '22',
  source: null,
  destination: null,
  interface: null,
  comment: null,
  target: null,
  position: null,
  ...over,
});

describe('firewall rule in words', () => {
  it('describes an allow rule', () => {
    expect(describeRule(rule(), t)).toBe('Разрешить входящие TCP на порт 22 с любого адреса');
  });
  it('describes a blocking rule with ports, source and interface', () => {
    expect(
      describeRule(
        rule({ action: 'reject', ports: '80,443', source: '192.0.2.0/24', interface: 'eth0' }),
        t,
      ),
    ).toBe('Отклонить с ответом входящие TCP на порты 80,443 с 192.0.2.0/24 через eth0');
  });
  it('tells allow from block', () => {
    expect(effectOf('allow')).toBe('allow');
    expect(effectOf('deny')).toBe('block');
    expect(effectOf('reject')).toBe('block');
    expect(effectOf('limit')).toBe('limit');
    expect(effectOf('jump')).toBe('other');
  });
});

describe('SSH guard', () => {
  it('matches sources and CIDRs', () => {
    expect(sourceCovers(null, '203.0.113.7')).toBe(true);
    expect(sourceCovers('203.0.113.0/24', '203.0.113.7')).toBe(true);
    expect(sourceCovers('192.0.2.0/24', '203.0.113.7')).toBe(false);
    expect(sourceCovers('2001:db8::/32', '203.0.113.7')).toBeNull();
  });
  it('marks rules that bear on the current SSH connection', () => {
    expect(sshTouch(rule(), SSH)).toEqual({ effect: 'allow', sure: true });
    expect(sshTouch(rule({ action: 'deny', ports: null }), SSH)).toEqual({
      effect: 'block',
      sure: true,
    });
    expect(sshTouch(rule({ ports: '80' }), SSH)).toBeNull();
    expect(sshTouch(rule({ protocol: 'udp' }), SSH)).toBeNull();
    expect(sshTouch(rule({ direction: 'out' }), SSH)).toBeNull();
    expect(sshTouch(rule({ source: '192.0.2.0/24' }), SSH)).toBeNull();
    expect(sshTouch(rule({ establishedOnly: true }), SSH)).toBeNull();
    expect(sshTouch(rule({ source: 'office.example' }), SSH)).toEqual({
      effect: 'allow',
      sure: false,
    });
  });
  it('warns before a rule that would drop the session', () => {
    expect(sshWarning({ kind: 'spec', spec: spec() }, rules(), SSH)).toBe(
      'ui3.security.fw.warn.blocks',
    );
    expect(sshWarning({ kind: 'spec', spec: spec({ action: 'allow' }) }, rules(), SSH)).toBeNull();
    expect(sshWarning({ kind: 'spec', spec: spec({ ports: '80' }) }, rules(), SSH)).toBeNull();
  });
  it('warns before deleting the rule that lets the session in', () => {
    expect(sshWarning({ kind: 'delete', rule: rule() }, rules(), SSH)).toBe(
      'ui3.security.fw.warn.deletesAllow',
    );
    expect(sshWarning({ kind: 'delete', rule: rule({ ports: '80' }) }, rules(), SSH)).toBeNull();
  });
  it('warns before enabling ufw with incoming denied and no SSH rule', () => {
    expect(sshWarning({ kind: 'toggle', enabled: true }, rules(), SSH)).toBe(
      'ui3.security.fw.warn.enableNoSsh',
    );
    expect(
      sshWarning({ kind: 'toggle', enabled: true }, rules({ rules: [rule()] }), SSH),
    ).toBeNull();
    expect(sshWarning({ kind: 'toggle', enabled: false }, rules(), SSH)).toBeNull();
  });
  it('stays silent without an SSH context (the core reports that)', () => {
    const none: SshContext = { clientIp: null, serverIp: null, serverPort: null };
    expect(sshWarning({ kind: 'spec', spec: spec() }, rules(), none)).toBeNull();
  });
});
