// Унификация UI v4, агент «states». Разворачивается в en.ts одним блоком.

import type { ui4StatesRu } from './ui4.states.ru';

export const ui4StatesEn: Record<keyof typeof ui4StatesRu, string> = {
  'ui4.states.empty.title': 'No data',
  'ui4.states.filtered.title': 'Nothing found',
  'ui4.states.filtered.description': 'No records match the search and filters.',
  'ui4.states.filtered.reset': 'Reset filter',
  'ui4.states.app.crashed': 'The interface ran into an error',
  'ui4.states.app.crashedHint':
    'Details are in the application log. Sessions in the core keep running.',
  'ui4.states.app.retry': 'Try again',
  'ui4.states.app.reload': 'Reload interface',
};
