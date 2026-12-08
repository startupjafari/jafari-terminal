import { useCallback, useMemo, useState } from 'react';
import type { SudoChoice } from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import type { SectionViewProps } from '../sections';
import { SudoControl } from '../sudo/SudoControl';
import { useSudo } from '../sudo/sudo';
import { certsApi } from './api';
import type { CertsCtx } from './context';
import { EnvTab } from './EnvTab';
import { FilesTab } from './FilesTab';
import { TlsTab } from './TlsTab';
import { useLoad } from './useLoad';

type Tab = 'files' | 'tls' | 'env';

/**
 * Certificate Manager (ТЗ §14): certificate and key store files of the
 * server, a TLS check of any host as the server sees it, and the server's
 * crypto environment. Certificates are parsed in the core; only checks that
 * need the server's trust store or a secret run OpenSSL/keytool there.
 */
export default function CertsSection({ sessionId, compact }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('files');
  const sudo = useSudo(sessionId);
  const fetchEnv = useCallback(() => certsApi.env(sessionId), [sessionId]);
  const envLoad = useLoad(fetchEnv);
  const env = envLoad.data ?? null;

  const choiceKey = JSON.stringify(sudo.choice);
  const ctx = useMemo<CertsCtx>(
    () => ({ sessionId, sudo: JSON.parse(choiceKey) as SudoChoice, env }),
    [sessionId, choiceKey, env],
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-3">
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
        <span className="flex-1" />
        {tab === 'files' && <SudoControl sudo={sudo} />}
      </div>
      {tab === 'files' && <FilesTab ctx={ctx} compact={compact} />}
      {tab === 'tls' && <TlsTab ctx={ctx} />}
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
