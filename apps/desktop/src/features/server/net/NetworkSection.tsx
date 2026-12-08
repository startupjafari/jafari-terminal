import { Activity, Network, Plug } from 'lucide-react';

import { t } from '../../../shared/i18n';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import type { SectionViewProps } from '../sections';
import { NetDiagnosticsView } from './NetDiagnosticsView';
import { NetOverviewView } from './NetOverviewView';
import { NetPortsView } from './NetPortsView';
import { useNetUi, type NetTab } from './store';

/**
 * Network Manager (ТЗ §10): the server's interfaces, routes and DNS, its
 * ports with their processes, and the diagnostics (ping, ports, DNS,
 * traceroute, route, TLS) from this computer or from the server.
 */
export default function NetworkSection({ sessionId, tabId, compact }: SectionViewProps) {
  const tab = useNetUi((s) => s.tab[tabId] ?? 'overview');
  const setTab = useNetUi((s) => s.setTab);
  const patchDiag = useNetUi((s) => s.patchDiag);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <SegmentedTabs<NetTab>
          compact
          aria-label={t('net.tabs')}
          value={tab}
          onChange={(v) => setTab(tabId, v)}
          items={[
            { value: 'overview', label: t('net.tab.overview'), icon: Network },
            { value: 'ports', label: t('net.tab.ports'), icon: Plug },
            { value: 'diag', label: t('net.tab.diag'), icon: Activity },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'overview' && <NetOverviewView sessionId={sessionId} compact={compact} />}
        {tab === 'ports' && (
          <NetPortsView
            sessionId={sessionId}
            onCheckPort={(host, port) => {
              patchDiag(tabId, { tool: 'ports', source: 'server', host, ports: String(port) });
              setTab(tabId, 'diag');
            }}
          />
        )}
        {tab === 'diag' && (
          <NetDiagnosticsView sessionId={sessionId} tabId={tabId} compact={compact} />
        )}
      </div>
    </div>
  );
}
