import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { setOsForTesting } from '../../app/platform';
import { ACTIONS } from '../../app/shortcuts';
import { useProfiles } from '../../stores/profiles';
import { useSettings } from '../../stores/settings';
import { installFakeCore } from '../../test/fakeCore';
import { bindingConflicts } from './HotkeysSection';
import { SettingsPane } from './panes';
import { SETTINGS_PANES, searchSettings, settingsIndex } from './registry';

afterEach(() => setOsForTesting(null));

describe('settings search index', () => {
  it.each(SETTINGS_PANES.map((p) => p.id))(
    'every setting of «%s» the search knows is on that pane',
    async (pane) => {
      const core = installFakeCore();
      const settings = core.settings();
      useSettings.setState({ settings });
      useProfiles.setState({ secrets: null, knownHosts: [] });
      const { container } = render(<SettingsPane id={pane} settings={settings} />);
      const ids = settingsIndex()
        .filter((e) => e.pane === pane)
        .map((e) => e.id);
      expect(ids.length).toBeGreaterThan(0);
      await waitFor(() => {
        const missing = ids.filter(
          (id) => !container.querySelector(`[data-setting="${CSS.escape(id)}"]`),
        );
        expect(missing).toEqual([]);
      });
    },
  );

  it('ids are unique', () => {
    const ids = settingsIndex().map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('finds by label first, then by keywords; ё = е, case does not matter', () => {
    expect(searchSettings('ТЕМА')[0]?.id).toBe('theme');
    expect(searchSettings('zoom').map((e) => e.id)).toContain('uiScale');
    expect(searchSettings('мигающии').length).toBe(0);
    expect(searchSettings('тёмная').map((e) => e.id)).toContain('theme');
    expect(searchSettings('known_hosts').map((e) => e.pane)).toEqual(
      expect.arrayContaining(['security']),
    );
    expect(searchSettings('   ')).toEqual([]);
  });
});

describe('hotkey conflicts', () => {
  it.each(['linux', 'windows', 'macos'] as const)('the defaults on %s have none', (os) => {
    setOsForTesting(os);
    expect(bindingConflicts({})).toEqual(new Map());
  });

  it('marks every action that shares a saved chord', () => {
    setOsForTesting('linux');
    const [a, b] = ACTIONS.filter((x) => x.chordOn('linux'));
    const conflicts = bindingConflicts({ [b!.id]: a!.chordOn('linux')! });
    expect(conflicts.get(a!.id)?.map((x) => x.id)).toEqual([b!.id]);
    expect(conflicts.get(b!.id)?.map((x) => x.id)).toEqual([a!.id]);
  });
});
