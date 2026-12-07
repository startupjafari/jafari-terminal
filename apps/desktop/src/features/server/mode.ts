import type { TerminalTab } from '../workspace/layout';
import { DEFAULT_SECTION, sectionById } from './sections';

/**
 * ТЗ §28: classic — the terminal only; visual — the section bar, one section
 * at a time; hybrid — the terminal with a section (files by default) beside it.
 */
export type WorkspaceMode = 'classic' | 'visual' | 'hybrid';

/** The tab's mode; anything unknown (a newer build's mode) reads as visual. */
export function tabMode(tab: Pick<TerminalTab, 'server'>): WorkspaceMode {
  const m = tab.server?.mode;
  return m === 'classic' || m === 'hybrid' ? m : 'visual';
}

/** The tab's open section, falling back to the terminal for unknown ids. */
export function tabSection(tab: Pick<TerminalTab, 'server'>): string {
  return sectionById(tab.server?.section ?? DEFAULT_SECTION).id;
}

/** What the hybrid layout shows beside the terminal: files unless another section was chosen. */
export const HYBRID_DEFAULT = 'files';

export function sideSection(tab: Pick<TerminalTab, 'server'>): string {
  const s = tabSection(tab);
  return s === 'terminal' ? HYBRID_DEFAULT : s;
}
