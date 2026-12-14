import { describe, expect, it } from 'vitest';
import type { K8sEventRow, K8sPodRow } from '@jafari-terminal/shared-types';

import { suggestLocalPort } from './actions';
import { detailTabs, editable } from './Details';
import { age, bytes, cpu, duration, explain, explainProblem, problemCode } from './format';
import { availableKinds, KINDS, objectRef } from './kinds';
import { rowKey, rowName, searchText, servicePorts } from './ResourcePane';

const pod = (over: Partial<K8sPodRow> = {}): K8sPodRow => ({
  name: 'web-1',
  namespace: 'demo',
  phase: 'Running',
  status: 'Running',
  ready: 1,
  total: 1,
  restarts: 0,
  node: 'n1',
  ip: '192.0.2.5',
  containers: ['nginx'],
  initContainers: [],
  owner: 'ReplicaSet/web-5cd8',
  created: 0,
  health: 'ok',
  ...over,
});

const event: K8sEventRow = {
  id: 'demo/web.1',
  namespace: 'demo',
  eventType: 'Warning',
  reason: 'BackOff',
  message: 'Back-off restarting failed container',
  objectKind: 'Pod',
  objectName: 'crasher',
  count: 3,
  source: 'kubelet',
  lastSeen: 0,
};

describe('k8s formatting', () => {
  it('writes ages and durations like kubectl', () => {
    const now = 10 * 24 * 3600 * 1000;
    expect(age(now - 45_000, now)).toBe('45s');
    expect(age(now - 12 * 60_000, now)).toBe('12m');
    expect(age(now - 5 * 3600_000, now)).toBe('5h');
    expect(age(0, now)).toBe('10d');
    expect(age(null, now)).toBe('—');
    // A clock behind the cluster's does not give negative ages.
    expect(age(now + 5000, now)).toBe('0s');
    expect(duration(11_000)).toBe('11s');
    expect(duration(184_000)).toBe('3m4s');
    expect(duration(2 * 3600_000 + 5 * 60_000)).toBe('2h5m');
    expect(duration(null)).toBe('—');
  });

  it('writes sizes and CPU in Kubernetes units', () => {
    expect(bytes(64 * 1024 * 1024)).toBe('64Mi');
    expect(bytes(1.5 * 1024 ** 3)).toBe('1.5Gi');
    expect(bytes(512)).toBe('512B');
    expect(bytes(null)).toBe('—');
    expect(cpu(250)).toBe('250m');
    expect(cpu(2000)).toBe('2');
    expect(cpu(1500)).toBe('1.5');
  });

  it('explains every error the core sends', () => {
    expect(problemCode('kubeconfigDenied')).toBe('k8s.kubeconfig_denied');
    expect(explainProblem({ kind: 'noConfig', message: 'x' }).title).toBe(
      'Нет kubeconfig или в нём нет контекстов',
    );
    const conflict = explain({ code: 'k8s.conflict', message: 'the object has been modified' });
    expect(conflict.title).toMatch(/изменился после чтения/);
    expect(conflict.detail).toBe('the object has been modified');
    expect(explain({ code: 'k8s.forbidden', message: 'm' }).title).toBe('Нет прав (RBAC)');
    expect(explain({ code: 'k8s.invalid', message: 'm' }).title).toBe('Манифест отклонён');
    // Something new still says what kubectl said.
    expect(explain({ code: 'k8s.brand_new', message: 'boom' }).detail).toBe('boom');
  });
});

describe('k8s kinds and rows', () => {
  it('covers every section of ТЗ §19, Helm only with helm', () => {
    expect(KINDS).toHaveLength(16);
    expect(availableKinds(false).some((k) => k.kind === 'helmReleases')).toBe(false);
    expect(availableKinds(true).some((k) => k.kind === 'helmReleases')).toBe(true);
  });

  it('names objects to the core with the namespace only where it applies', () => {
    expect(objectRef('pods', { name: 'a', namespace: 'demo' })).toEqual({
      kind: 'pods',
      namespace: 'demo',
      name: 'a',
    });
    expect(objectRef('nodes', { name: 'n1', namespace: 'x' }).namespace).toBeNull();
  });

  it('gives rows stable ids, names and filter text', () => {
    expect(rowKey(pod())).toBe('demo/web-1');
    expect(rowKey(event)).toBe('demo/web.1');
    expect(rowKey({ name: 'n1', phase: 'Active', created: 0 })).toBe('n1');
    expect(rowName(event)).toBe('Pod/crasher');
    expect(searchText(event)).toContain('back-off');
    expect(searchText(pod())).toContain('demo');
  });

  it('reads service ports for port-forward', () => {
    expect(servicePorts(['80/TCP', '8080:30080/TCP', '53/UDP', 'junk'])).toEqual([80, 8080, 53]);
    expect(suggestLocalPort(80)).toBe(8080);
    expect(suggestLocalPort(5432)).toBe(5432);
  });

  it('offers details per kind; secrets are never edited', () => {
    expect(detailTabs('pods')).toEqual(['describe', 'yaml', 'logs']);
    expect(detailTabs('deployments')).toEqual(['describe', 'yaml', 'history']);
    expect(detailTabs('secrets')).toEqual(['describe', 'yaml', 'keys']);
    expect(detailTabs('events')).toEqual([]);
    expect(detailTabs('helmReleases')).toEqual([]);
    expect(editable('configMaps')).toBe(true);
    expect(editable('secrets')).toBe(false);
  });
});
