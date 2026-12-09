// Automation layout v5: English twin of server.ru.ts.

import type { auto5ServerRu } from './server.ru';

export const auto5ServerEn: Record<keyof typeof auto5ServerRu, string> = {
  'auto5.server.list': 'Runbooks to run on this server',
  'auto5.server.lastRunHere': 'Last run of «{name}» on this server: {status}, {time}',
  'auto5.server.runDetails': 'Results of the «{name}» run',
};
