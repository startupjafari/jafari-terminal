import { useCallback, useMemo, useState } from 'react';
import type { SudoChoice } from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Toolbar, ToolbarSpacer } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { SudoControl } from '../sudo/SudoControl';
import { useSudo } from '../sudo/sudo';
import { certsApi } from './api';
import type { CertsCtx } from './context';
import { EnvTab } from './EnvTab';
import { FilesTab } from './FilesTab';
import { TlsTab } from './TlsTab';
import { useLoad } from './useLoad';
// ── s7a: links ──
import { useIntent } from '../links/links';
// ── end s7a ──

type Tab = 'files' | 'tls' | 'env';

/**
 * Certificate Manager (ТЗ §14): certificate and key store files of the
 * server, a TLS check of any host as the server sees it, and the server's
 * crypto environment. Certificates are parsed in the core; only checks that
 * need the server's trust store or a secret run OpenSSL/keytool there.
 */
export default function CertsSection({ sessionId, tabId, compact }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('files');
  // ── s7a: links ── a certificate file, or a host to check (TLS from «Сеть»)
  const [seed, setSeed] = useState<{
    n: number;
    path?: string;
    tls?: { host: string; port: number };
  }>({ n: 0 });
  useIntent(tabId, 'certs', (i) => {
    if (i.host) {
      setSeed((s) => ({ n: s.n + 1, tls: { host: i.host!, port: i.port ?? 443 } }));
      setTab('tls');
    } else if (i.path) {
      setSeed((s) => ({ n: s.n + 1, path: i.path }));
      setTab('files');
    }
  });
  // ── end s7a ──
  const sudo = useSudo(sessionId);
  const fetchEnv = useCallback(() => certsApi.env(sessionId), [sessionId]);
  const envLoad = useLoad(fetchEnv);
  const env = envLoad.data ?? null;

  const choiceKey = JSON.stringify(sudo.choice);
  const ctx = useMemo<CertsCtx>(
    () => ({ sessionId, sudo: JSON.parse(choiceKey) as SudoChoice, env, tabId }),
    [sessionId, choiceKey, env, tabId],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.certs')}>
        <SegmentedTabs<Tab>
          aria-label={t('section.certs')}
          compact
          value={tab}
          onChange={setTab}
          items={[
            { value: 'files', label: t('certs.tab.files') },
            { value: 'tls', label: t('certs.tab.tls') },
            { value: 'env', label: t('certs.tab.env') },
          ]}
        />
        <ToolbarSpacer />
        {tab === 'files' && <SudoControl sudo={sudo} />}
      </Toolbar>
      {tab === 'files' && (
        <FilesTab key={seed.n} ctx={ctx} compact={compact} initialPath={seed.path} />
      )}
      {tab === 'tls' && <TlsTab key={seed.n} ctx={ctx} initial={seed.tls} />}
      {tab === 'env' && (
        <EnvTab
          env={env}
          error={envLoad.error}
          loading={envLoad.loading}
          onRefresh={envLoad.reload}
        />
      )}
    </div>
  );
}
