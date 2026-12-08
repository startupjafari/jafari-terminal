import { Activity, Network, Plug } from 'lucide-react';

import { t } from '../../../shared/i18n';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Toolbar } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { NetDiagnosticsView } from './NetDiagnosticsView';
import { NetOverviewView } from './NetOverviewView';
import { NetPortsView } from './NetPortsView';
import { useNetUi, type NetTab } from './store';
// ── s7a: links ──
import { useState } from 'react';
import { useIntent } from '../links/links';
// ── end s7a ──

/**
 * Network Manager (ТЗ §10): the server's interfaces, routes and DNS, its
 * ports with their processes, and the diagnostics (ping, ports, DNS,
 * traceroute, route, TLS) from this computer or from the server.
 */
export default function NetworkSection({ sessionId, tabId, compact }: SectionViewProps) {
  const tab = useNetUi((s) => s.tab[tabId] ?? 'overview');
  const setTab = useNetUi((s) => s.setTab);
  const patchDiag = useNetUi((s) => s.patchDiag);
  // ── s7a: links ── a port (a process's socket) or a prefilled diagnostic
  const [portSeed, setPortSeed] = useState<{ query: string; n: number }>({ query: '', n: 0 });
  useIntent(tabId, 'network', (i) => {
    if (i.diag) {
      const d = i.diag;
      patchDiag(tabId, {
        tool: d.tool,
        source: 'server',
        host: d.host,
        ...(d.tool === 'dns' ? { dnsName: d.host } : {}),
        ...(d.tool === 'tls' && d.port ? { tlsPort: d.port } : {}),
        ...(d.tool === 'ports' && d.port ? { ports: String(d.port) } : {}),
      });
      setTab(tabId, 'diag');
      return;
    }
    if (i.port !== undefined) {
      setPortSeed((s) => ({ query: String(i.port), n: s.n + 1 }));
      setTab(tabId, 'ports');
      return;
    }
    if (i.tab) setTab(tabId, i.tab === 'diagnostics' ? 'diag' : i.tab);
  });
  // ── end s7a ──
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <Toolbar label={t('net.tabs')}>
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
      </Toolbar>
      {/* Each view scrolls its own area (tables keep their header in view). */}
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'overview' && <NetOverviewView sessionId={sessionId} compact={compact} />}
        {tab === 'ports' && (
          <NetPortsView
            key={portSeed.n}
            initialQuery={portSeed.query}
            tabId={tabId}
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
