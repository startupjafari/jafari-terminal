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
  // File manager
  'ui3.terminal.files.local': 'Local computer',
  'ui3.terminal.files.server': 'Server “{name}”',
  'ui3.terminal.files.actions': 'Actions: {title}',
  'ui3.terminal.files.nav': 'Navigation: {title}',
  'ui3.terminal.files.back': 'Back',
  'ui3.terminal.files.forward': 'Forward',
  'ui3.terminal.files.up': 'Up',
  'ui3.terminal.files.refresh': 'Refresh',
  'ui3.terminal.files.newFile': 'New file',
  'ui3.terminal.files.newFileMenu': 'New file…',
  'ui3.terminal.files.exists': '“{name}” already exists in this folder — no file created.',
  'ui3.terminal.files.listFailed': 'Could not open the folder',
  'ui3.terminal.files.split': 'Panel border',
  // Transfer queue
  'ui3.terminal.transfers.file': 'File',
  'ui3.terminal.transfers.direction': 'Direction',
  'ui3.terminal.transfers.upload': 'To server',
  'ui3.terminal.transfers.download': 'From server',
  'ui3.terminal.transfers.progress': 'Progress',
  'ui3.terminal.transfers.amount': 'Done / total',
  'ui3.terminal.transfers.speed': 'Speed',
  'ui3.terminal.transfers.eta': 'Left',
  'ui3.terminal.transfers.state': 'State',
  'ui3.terminal.transfers.overwrite': 'Replace “{name}” at the destination',
  'ui3.terminal.transfers.keepBoth': 'Keep both',
  'ui3.terminal.transfers.skip': 'Skip',
  'ui3.terminal.transfers.conflicts': 'name taken: {n}',
};
