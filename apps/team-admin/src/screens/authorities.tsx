import type { CaInfo } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { CodeBlock, CopyIconButton } from '../components/copy';
import { Page, QueryView, Section } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { EmptyState } from '../ui/empty-state';

/** Paths the agent uses on a target server (ARCHITECTURE §3.3). */
export const SSHD_CONFIG_LINES = [
  'TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub',
  'AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u',
  'RevokedKeys /etc/ssh/jafari-team/revoked.krl',
  'HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub',
].join('\n');

/** Content of `user_ca.pub`: every user CA (two during a rotation), one per line. */
export function userCaFile(cas: readonly CaInfo[]): string {
  return cas
    .filter((c) => c.kind === 'user')
    .map((c) => c.publicKey)
    .join('\n');
}

/** `known_hosts` lines that make an OpenSSH client trust the space's host CAs. */
export function knownHostsLines(cas: readonly CaInfo[]): string {
  return cas
    .filter((c) => c.kind === 'host')
    .map((c) => `@cert-authority * ${c.publicKey}`)
    .join('\n');
}

function CaCard({ ca }: { ca: CaInfo }) {
  const kind =
    ca.kind === 'user' || ca.kind === 'host' ? t(`cas.kind.${ca.kind}` as MessageKey) : ca.kind;
  const signer =
    ca.signer === 'file' || ca.signer === 'pkcs11'
      ? t(`cas.signer.${ca.signer}` as MessageKey)
      : ca.signer;
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-heading">{kind}</h3>
        {ca.active ? (
          <Badge variant="success">{t('cas.active')}</Badge>
        ) : (
          <Badge variant="secondary">{t('cas.inactive')}</Badge>
        )}
        <Badge variant={ca.signer === 'pkcs11' ? 'info' : 'warning'}>{signer}</Badge>
        <span className="ml-auto text-caption text-muted-foreground">
          {t('cas.created', { time: formatTime(ca.createdAt) })}
        </span>
      </header>
      <div className="flex flex-col gap-1">
        <p className="text-caption text-muted-foreground">{t('cas.fingerprint')}</p>
        <p className="flex items-center gap-1">
          <span className="font-mono text-mono break-all">{ca.fingerprint}</span>
          <CopyIconButton value={ca.fingerprint} label={t('cas.copyFingerprint')} />
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-caption text-muted-foreground">{t('cas.publicKey')}</p>
        <CodeBlock value={ca.publicKey} copyLabel={t('cas.copyKey')} />
      </div>
      {ca.signer === 'file' && ca.active && (
        <p className="text-caption text-warning">{t('cas.fileWarning')}</p>
      )}
    </article>
  );
}

export function AuthoritiesScreen() {
  const api = useApi();
  const query = useQuery(() => api.cas(), 'cas');
  return (
    <Page title={t('nav.authorities')} subtitle={t('cas.subtitle')}>
      <QueryView
        query={query}
        isEmpty={(cas) => cas.length === 0}
        empty={<EmptyState bordered fill={false} title={t('cas.empty')} />}
      >
        {(cas) => (
          <>
            <Section title={t('cas.list.title')} description={t('cas.list.description')}>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(28rem,1fr))] gap-3">
                {cas.map((ca) => (
                  <CaCard key={`${ca.kind}/${ca.fingerprint}`} ca={ca} />
                ))}
              </div>
            </Section>
            <Section title={t('cas.sshd.title')} description={t('cas.sshd.description')}>
              <div className="flex flex-col gap-1">
                <p className="text-label">/etc/ssh/sshd_config</p>
                <CodeBlock value={SSHD_CONFIG_LINES} copyLabel={t('cas.sshd.copy')} />
              </div>
              <div className="flex flex-col gap-1">
                <p className="text-label">/etc/ssh/jafari-team/user_ca.pub</p>
                <CodeBlock value={userCaFile(cas)} copyLabel={t('cas.sshd.copyUserCa')} />
                <p className="text-caption text-muted-foreground">{t('cas.sshd.reload')}</p>
              </div>
            </Section>
            <Section title={t('cas.client.title')} description={t('cas.client.description')}>
              <div className="flex flex-col gap-1">
                <p className="text-label">~/.ssh/known_hosts</p>
                <CodeBlock value={knownHostsLines(cas)} copyLabel={t('cas.client.copy')} />
              </div>
            </Section>
          </>
        )}
      </QueryView>
    </Page>
  );
}
