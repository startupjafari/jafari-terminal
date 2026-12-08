// UI refactor v3, Terminal agent. Spread into en.ts as one block.

import type { ui3TerminalRu } from './ui3.terminal.ru';

export const ui3TerminalEn: Record<keyof typeof ui3TerminalRu, string> = {
  // Terminal panes
  'ui3.terminal.pane.resize': 'Pane border',
  'ui3.terminal.pane.starting': 'Starting {name}…',
  'ui3.terminal.pane.actions': 'Terminal pane actions',
  'ui3.terminal.pane.find': 'Find in output',
  'ui3.terminal.pane.fontSmaller': 'Smaller terminal font',
  'ui3.terminal.pane.fontLarger': 'Larger terminal font',
  'ui3.terminal.pane.splitRight': 'Split right',
  'ui3.terminal.pane.splitDown': 'Split down',
  'ui3.terminal.pane.showFiles': 'Server files beside',
  'ui3.terminal.pane.hideFiles': 'Hide server files',
  'ui3.terminal.pane.more': 'Pane menu',
  // Hybrid layout
  'ui3.terminal.hybrid.fold': 'Collapse the “{name}” column',
  'ui3.terminal.hybrid.unfold': 'Expand the “{name}” column',
};
