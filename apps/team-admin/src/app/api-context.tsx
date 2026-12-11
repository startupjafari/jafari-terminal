import { createContext, useContext, type ReactNode } from 'react';

import type { TeamApi } from '../api/types';

const ApiContext = createContext<TeamApi | null>(null);

export function ApiProvider({ api, children }: { api: TeamApi; children: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>;
}

export function useApi(): TeamApi {
  const api = useContext(ApiContext);
  if (!api) throw new Error('useApi outside <ApiProvider>');
  return api;
}
