import { beforeEach, describe, expect, it } from 'vitest';

import { docKey, docsOf, MAX_DOCS, useServerEditor, type EditTarget } from './store';

const file = (path: string): EditTarget => ({
  side: 'remote',
  browserId: 'b1',
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  where: 'Сервер «web»',
});

const docs = () => docsOf(useServerEditor.getState(), 's1');

describe('server editor tabs', () => {
  beforeEach(() => useServerEditor.setState({ bySession: {} }));

  it('opens a file once; opening it again focuses its tab', () => {
    const s = useServerEditor.getState();
    s.openDoc('s1', file('/etc/a.conf'));
    s.openDoc('s1', file('/etc/b.conf'));
    s.openDoc('s1', file('/etc/a.conf'));
    expect(docs().docs.map((d) => d.path)).toEqual(['/etc/a.conf', '/etc/b.conf']);
    expect(docs().active).toBe(docKey(file('/etc/a.conf')));
    // Each server has its own tabs; a local file is another document.
    s.openDoc('s2', file('/etc/a.conf'));
    s.openDoc('s1', { ...file('/etc/a.conf'), side: 'local', browserId: null });
    expect(docs().docs).toHaveLength(3);
    expect(docsOf(useServerEditor.getState(), 's2').docs).toHaveLength(1);
  });

  it('closing the shown tab shows its left neighbour; dirty marks go with it', () => {
    const s = useServerEditor.getState();
    for (const p of ['/a', '/b', '/c']) s.openDoc('s1', file(p));
    s.activate('s1', docKey(file('/b')));
    s.setDirty('s1', docKey(file('/b')), true);
    s.closeDoc('s1', docKey(file('/b')));
    expect(docs().active).toBe(docKey(file('/a')));
    expect(docs().dirty).toEqual([]);
    s.closeDoc('s1', docKey(file('/a')));
    expect(docs().active).toBe(docKey(file('/c')));
    s.closeDoc('s1', docKey(file('/c')));
    expect(docs()).toEqual({ docs: [], active: null, dirty: [] });
  });

  it('too many tabs: the oldest one without unsaved changes gives way', () => {
    const s = useServerEditor.getState();
    s.openDoc('s1', file('/0'));
    s.setDirty('s1', docKey(file('/0')), true);
    for (let i = 1; i <= MAX_DOCS; i += 1) s.openDoc('s1', file(`/${i}`));
    const paths = docs().docs.map((d) => d.path);
    expect(paths).toHaveLength(MAX_DOCS);
    expect(paths).toContain('/0');
    expect(paths).not.toContain('/1');
  });

  it('a closed session takes its tabs', () => {
    useServerEditor.getState().openDoc('s1', file('/a'));
    useServerEditor.getState().forget('s1');
    expect(useServerEditor.getState().bySession).toEqual({});
  });
});
