import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import type { CryptoEnvironment } from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { Badge } from '../../../shared/ui/badge';
import { ErrorState } from '../../../shared/ui/error-state';
import { DetailsSkeleton } from '../../../shared/ui/skeletons';
import { Panel, PanelLayout } from '../../../shared/ui/panel';

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-caption break-words">{children}</dd>
    </>
  );
}

/**
 * What the server's crypto can do (ТЗ §14 «определение возможностей
 * окружения, включая ГОСТ»): OpenSSL, providers, engines, keytool.
 */
export function EnvTab({
  env,
  error,
  loading,
  onRefresh,
}: {
  env: CryptoEnvironment | null;
  error: string | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <PanelLayout>
      <Panel
        className="flex-1"
        title={t('certs.tab.env')}
        actions={
          <Button icon={<RefreshCw size={16} />} busy={loading} onClick={onRefresh}>
            {t('certs.env.refresh')}
          </Button>
        }
        padded={!!env}
        scroll
      >
        {error && env && (
          // A failed refresh keeps what was shown.
          <ErrorState
            variant="inline"
            title={t('ui3.security.certs.envFailed')}
            details={error}
            onRetry={onRefresh}
            retrying={loading}
            retryLabel={t('certs.env.retry')}
          />
        )}
        {error && !env ? (
          <ErrorState
            title={t('ui3.security.certs.envFailed')}
            details={error}
            onRetry={onRefresh}
            retrying={loading}
            retryLabel={t('certs.env.retry')}
          />
        ) : !env ? (
          <DetailsSkeleton rows={6} />
        ) : (
          <div className={error ? 'mt-3 flex flex-col gap-3' : 'flex flex-col gap-3'}>
            <dl className="grid grid-cols-[minmax(8rem,max-content)_1fr] gap-x-3 gap-y-1.5">
              <Line label="OpenSSL">{env.openssl ?? t('certs.env.none')}</Line>
              <Line label={t('certs.env.providers')}>
                {env.providers.length ? env.providers.join(', ') : '—'}
              </Line>
              <Line label={t('certs.env.engines')}>
                {env.engines.length ? env.engines.join(', ') : '—'}
              </Line>
              <Line label={t('certs.env.gost')}>
                <Badge variant={env.gost ? 'success' : 'secondary'}>
                  {env.gost ? t('certs.env.gostYes') : t('certs.env.gostNo')}
                </Badge>
              </Line>
              <Line label="keytool">{env.keytool ?? t('certs.env.none')}</Line>
              <Line label="Java">{env.java ?? t('certs.env.none')}</Line>
            </dl>
            <p className="text-caption text-muted-foreground">
              {env.gost ? t('certs.env.gostYesHint') : t('certs.env.gostNoHint')}
            </p>
            {!env.openssl && (
              <p className="text-caption text-warning">{t('certs.env.noOpensslHint')}</p>
            )}
          </div>
        )}
      </Panel>
    </PanelLayout>
  );
}
