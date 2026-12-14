import { describe, expect, it } from 'vitest';
import type { FirewallRule, FirewallRules, RuleSpec } from '@jafari-terminal/shared-types';

import { cleanSpec, editable, emptySpec, placeOf, secondsLeft, specOf, specProblem } from './model';

const rule = (over: Partial<FirewallRule> = {}): FirewallRule => ({
  id: 'ipv4/filter/INPUT/3',
  position: 3,
  direction: 'in',
  action: 'allow',
  actionDetail: null,
  protocol: 'tcp',
  ports: '22',
  source: '192.0.2.0/24',
  destination: null,
  interface: null,
  family: 'ipv4',
  table: 'filter',
  chain: 'INPUT',
  zone: null,
  comment: 'ssh',
  raw: '-A INPUT -s 192.0.2.0/24 -p tcp --dport 22 -j ACCEPT',
  editable: true,
  establishedOnly: false,
  ...over,
});

const rules = (over: Partial<FirewallRules> = {}): FirewallRules => ({
  backend: 'iptables',
  enabled: true,
  policies: [],
  rules: [],
  targets: [
    { id: 'filter/OUTPUT', direction: 'out', family: 'ipv4', label: 'OUTPUT' },
    { id: 'filter/INPUT', direction: 'in', family: 'ipv4', label: 'INPUT' },
  ],
  defaultZone: null,
  logging: null,
  raw: '',
  truncated: false,
  readAt: 0,
  ...over,
});

describe('firewall model', () => {
  it('starts a new rule on the first inbound target', () => {
    expect(emptySpec('iptables', rules()).target).toBe('filter/INPUT');
    expect(emptySpec('firewalld', rules({ defaultZone: 'public' })).target).toBe('public');
    expect(emptySpec('ufw', null).target).toBeNull();
  });

  it('turns an existing rule into editor values per backend', () => {
    const s = specOf(rule(), 'iptables');
    expect(s).toMatchObject({ target: 'filter/INPUT', ports: '22', position: 3, action: 'allow' });
    const nft = specOf(
      rule({ id: 'inet/filter/input/7', table: 'filter', chain: 'input' }),
      'nftables',
    );
    expect(nft.target).toBe('inet/filter/input');
    const fwd = specOf(rule({ zone: 'public', action: 'jump', protocol: 'icmp' }), 'firewalld');
    expect(fwd).toMatchObject({
      target: 'public',
      position: null,
      action: 'allow',
      protocol: null,
    });
  });

  it('sends nulls for empty fields', () => {
    const s: RuleSpec = { ...emptySpec('ufw', null), ports: ' 80 ', source: '  ', protocol: '' };
    expect(cleanSpec(s)).toMatchObject({
      ports: '80',
      source: null,
      protocol: null,
      comment: null,
    });
  });

  it('catches obvious problems before the round trip', () => {
    const base = emptySpec('ufw', null);
    expect(specProblem({ ...base, ports: '22,80:90' }, 'ufw')).toBeNull();
    expect(specProblem({ ...base, ports: '22;reboot' }, 'ufw')).toBe('fw.editor.portsHint');
    expect(specProblem({ ...base, target: null }, 'iptables')).toBe('fw.editor.target.required');
    expect(specProblem({ ...base, target: null }, 'ufw')).toBeNull();
  });

  it('counts the rollback window down and stops at zero', () => {
    expect(secondsLeft(10_000, 0)).toBe(10);
    expect(secondsLeft(10_000, 9_001)).toBe(1);
    expect(secondsLeft(10_000, 12_000)).toBe(0);
  });

  it('names where a rule sits and when changes are possible', () => {
    expect(placeOf(rule())).toBe('filter INPUT');
    expect(placeOf(rule({ zone: 'public' }))).toBe('public');
    expect(editable(rules())).toBe(true);
    expect(editable(rules({ backend: 'firewalld', enabled: false }))).toBe(false);
  });
});
