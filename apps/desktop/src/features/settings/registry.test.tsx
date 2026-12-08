import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { setOsForTesting } from '../../app/platform';
import { ACTIONS } from '../../app/shortcuts';
import { useProfiles } from '../../stores/profiles';
import { useSettings } from '../../stores/settings';
import { installFakeCore } from '../../test/fakeCore';
import { bindingConflicts } from './HotkeysSection';
import { SettingsPane } from './panes';
import { highlightParts, SETTINGS_PANES, searchSettings, settingsIndex } from './registry';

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

  // Descriptions that depend on state (the keychain, the vault, the log list)
  // or that the pane words differently: the search keeps a fixed text.
  const STATE_HINTS = new Set(['keychain', 'vault', 'logFiles']);

  it.each(SETTINGS_PANES.map((p) => p.id))(
    'every description of «%s» the search knows is the one its row shows',
    async (pane) => {
      const core = installFakeCore();
      const settings = core.settings();
      useSettings.setState({ settings });
      useProfiles.setState({ secrets: null, knownHosts: [] });
      const { container } = render(<SettingsPane id={pane} settings={settings} />);
      const entries = settingsIndex().filter(
        (e) => e.pane === pane && e.hint && !STATE_HINTS.has(e.id),
      );
      await waitFor(() => {
        const wrong = entries.filter((e) => {
          const row = container.querySelector(`[data-setting="${CSS.escape(e.id)}"]`);
          // The row's own text, or its group's subtitle.
          const text = (row?.closest('section') ?? row)?.textContent ?? '';
          return !text.includes(e.hint!);
        });
        expect(wrong.map((e) => e.id)).toEqual([]);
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

  it('finds by description too, after the names, and says where it matched', () => {
    // «моноширинный» is only in the font's description.
    const hits = searchSettings('встроенный моноширинный');
    expect(hits[0]).toMatchObject({ id: 'fontFamily', match: 'hint' });
    // A word in a name ranks that setting above one that has it in its description.
    const scale = searchSettings('масштаб');
    expect(scale[0]).toMatchObject({ id: 'uiScale', match: 'label' });
    // Found only by a keyword: neither name nor description.
    expect(searchSettings('zoom')[0]).toMatchObject({ id: 'uiScale', match: 'other' });
  });

  it('lights the query words in a text, whatever their case and «ё»', () => {
    expect(highlightParts('Тёмная тема', 'ТЕМ')).toEqual([
      { text: 'Тём', hit: true },
      { text: 'ная ', hit: false },
      { text: 'тем', hit: true },
      { text: 'а', hit: false },
    ]);
    expect(highlightParts('Шрифт', '')).toEqual([{ text: 'Шрифт', hit: false }]);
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
