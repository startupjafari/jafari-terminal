import type { TerminalTab } from '../workspace/layout';
import { DEFAULT_SECTION, sectionById } from './sections';

export type WorkspaceMode = 'classic' | 'visual';

/** The tab's mode; anything unknown (a newer build's mode) reads as visual. */
export function tabMode(tab: Pick<TerminalTab, 'server'>): WorkspaceMode {
  return tab.server?.mode === 'classic' ? 'classic' : 'visual';
}

/** The tab's open section, falling back to the terminal for unknown ids. */
export function tabSection(tab: Pick<TerminalTab, 'server'>): string {
  return sectionById(tab.server?.section ?? DEFAULT_SECTION).id;
}
