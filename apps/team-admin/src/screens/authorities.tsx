import { useState } from 'react';
import { Archive, RotateCw } from 'lucide-react';
import type { CaInfo } from '@jafari-terminal/shared-types/team';

import { toast } from 'sonner';

import { errorMessage, serverReason } from '../api/errors';
import { useApi } from '../app/api-context';
import { useMe } from '../app/session';
import { CaStateBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock, CopyIconButton } from '../components/copy';
import { Page, QueryView, Section } from '../components/page';
import { t, type MessageKey } from '../i18n';
import {
  caState,
  isTrusted,
  openRotation,
  retireBlockers,
  sortCas,
  type CaKind,
} from '../lib/ca';
import { formatTime } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';

/** Paths the agent uses on a target server (ARCHITECTURE §3.3). */
export const SSHD_CONFIG_LINES = [
  'TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub',
  'AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u',
  'RevokedKeys /etc/ssh/jafari-team/revoked.krl',
  'HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub',
].join('\n');

/** Content of `user_ca.pub`: every trusted user CA (two during a rotation), one per line. */
export function userCaFile(cas: readonly CaInfo[]): string {
  return cas
    .filter((c) => c.kind === 'user' && isTrusted(c))
    .map((c) => c.publicKey)
    .join('\n');
}

/** `known_hosts` lines that make an OpenSSH client trust the space's host CAs. */
export function knownHostsLines(cas: readonly CaInfo[]): string {
  return cas
    .filter((c) => c.kind === 'host' && isTrusted(c))
    .map((c) => `@cert-authority * ${c.publicKey}`)
    .join('\n');
}

const KINDS: readonly CaKind[] = ['user', 'host'];

function kindName(kind: string): string {
  return kind === 'user' || kind === 'host' ? t(`cas.kind.${kind}` as MessageKey) : kind;
}

function CaCard({
  ca,
  isOwner,
  onRetire,
}: {
  ca: CaInfo;
  isOwner: boolean;
  onRetire: (ca: CaInfo) => void;
}) {
  const state = caState(ca);
  const blockers = retireBlockers(ca);
  const signer =
    ca.signer === 'file' || ca.signer === 'pkcs11'
      ? t(`cas.signer.${ca.signer}` as MessageKey)
      : ca.signer;
  return (
    <article
      aria-label={`${kindName(ca.kind)} · ${t(`cas.state.${state}` as MessageKey)}`}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-heading">{kindName(ca.kind)}</h3>
        <CaStateBadge state={state} />
        <Badge variant={ca.signer === 'pkcs11' ? 'info' : 'warning'}>{signer}</Badge>
        <span className="ml-auto text-caption text-muted-foreground">
          {t('cas.created', { time: formatTime(ca.createdAt) })}
        </span>
      </header>
      <p className="text-caption text-muted-foreground">
        {t(`cas.state.${state}.hint` as MessageKey)}
      </p>
      {state === 'retired' && ca.retiredAt != null && (
        <p className="text-caption text-muted-foreground">
          {t('cas.retiredAt', { time: formatTime(ca.retiredAt) })}
        </p>
      )}
      {state === 'trust-only' && (
        <div
          className={
            blockers.length
              ? 'flex flex-col gap-1 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2'
              : 'flex flex-col gap-1 rounded-lg border border-success/40 bg-success/10 px-3 py-2'
          }
        >
          {blockers.length ? (
            <>
              <p className="text-label">
                {ca.neededUntil
                  ? t('cas.neededUntil', { time: formatTime(ca.neededUntil) })
                  : t('cas.stillNeeded')}
              </p>
              <ul className="list-disc pl-5 text-caption" aria-label={t('cas.blockers')}>
                {blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-label">{t('cas.retirable')}</p>
          )}
          {isOwner && (
            <div>
              <Button
                variant="outline"
                disabled={blockers.length > 0 || !ca.id}
                onClick={() => onRetire(ca)}
              >
                <Archive aria-hidden />
                {t('cas.retire.action')}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="flex flex-col gap-1">
        <p className="text-caption text-muted-foreground">{t('cas.fingerprint')}</p>
        <p className="flex items-center gap-1">
          <span className="font-mono text-mono break-all">{ca.fingerprint}</span>
          <CopyIconButton value={ca.fingerprint} label={t('cas.copyFingerprint')} />
        </p>
      </div>
      {state !== 'retired' && (
        <div className="flex flex-col gap-1">
          <p className="text-caption text-muted-foreground">{t('cas.publicKey')}</p>
          <CodeBlock value={ca.publicKey} copyLabel={t('cas.copyKey')} />
        </div>
      )}
      {ca.signer === 'file' && state === 'signing' && (
        <p className="text-caption text-warning">{t('cas.fileWarning')}</p>
      )}
    </article>
  );
}

export function AuthoritiesScreen() {
  const api = useApi();
  const isOwner = useMe().member.role === 'owner';
  const query = useQuery(() => api.cas(), 'cas');
  const [rotating, setRotating] = useState<CaKind>();
  const [retiring, setRetiring] = useState<CaInfo>();
  const [refusal, setRefusal] = useState<string>();
  const [retireBusy, setRetireBusy] = useState(false);
  const action = useAction();

  const closeRetire = () => {
    setRetiring(undefined);
    setRefusal(undefined);
  };

  return (
    <Page title={t('nav.authorities')} subtitle={t('cas.subtitle')}>
      <QueryView
        query={query}
        isEmpty={(cas) => cas.length === 0}
        empty={<EmptyState bordered fill={false} title={t('cas.empty')} />}
      >
        {(cas) => (
          <>
            <Section title={t('cas.rotation.title')} description={t('cas.rotation.description')}>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-3">
                {KINDS.map((kind) => {
                  const open = openRotation(cas, kind);
                  return (
                    <div
                      key={kind}
                      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
                    >
                      <p className="text-heading">{kindName(kind)}</p>
                      <p className="text-caption text-muted-foreground">
                        {open ? t('cas.rotation.open') : t('cas.rotation.none')}
                      </p>
                      {isOwner ? (
                        <div>
                          <Button
                            variant="outline"
                            disabled={open !== undefined}
                            onClick={() => setRotating(kind)}
                          >
                            <RotateCw aria-hidden />
                            {t('cas.rotate.action')}
                          </Button>
                        </div>
                      ) : (
                        <p className="text-caption text-muted-foreground">{t('cas.ownerOnly')}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </Section>
            <Section title={t('cas.list.title')} description={t('cas.list.description')}>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(28rem,1fr))] gap-3">
                {sortCas(cas).map((ca) => (
                  <CaCard
                    key={ca.id ?? `${ca.kind}/${ca.fingerprint}`}
                    ca={ca}
                    isOwner={isOwner}
                    onRetire={setRetiring}
                  />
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

      <ConfirmDialog
        open={rotating !== undefined}
        onOpenChange={(open) => !open && setRotating(undefined)}
        title={t('cas.rotate.title', { kind: rotating ? kindName(rotating) : '' })}
        confirmLabel={t('cas.rotate.confirm')}
        busy={action.busy}
        onConfirm={() => {
          const kind = rotating;
          if (!kind) return;
          void action
            .run(() => api.rotateCa(kind), t('cas.rotate.done', { kind: kindName(kind) }))
            .then((ok) => {
              setRotating(undefined);
              if (ok) query.reload();
            });
        }}
      >
        <p>{t('cas.rotate.lead')}</p>
        <ul className="list-disc pl-5">
          <li>{t('cas.rotate.step1')}</li>
          <li>{t('cas.rotate.step2')}</li>
          <li>
            {rotating === 'host' ? t('cas.rotate.step3.host') : t('cas.rotate.step3.user')}
          </li>
          <li>{t('cas.rotate.step4')}</li>
        </ul>
        <p className="text-warning">{t('cas.rotate.check')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={retiring !== undefined}
        onOpenChange={(open) => !open && closeRetire()}
        title={t('cas.retire.title', { kind: retiring ? kindName(retiring.kind) : '' })}
        confirmLabel={t('cas.retire.confirm')}
        destructive
        busy={retireBusy}
        onConfirm={() => {
          const caId = retiring?.id;
          if (!caId) return;
          setRefusal(undefined);
          setRetireBusy(true);
          api.retireCa(caId).then(
            () => {
              setRetireBusy(false);
              closeRetire();
              query.reload();
              toast.success(t('cas.retire.done'));
            },
            (e: unknown) => {
              setRetireBusy(false);
              // The server refuses while the CA is still needed and says why.
              const reason = serverReason(e);
              if (reason) {
                setRefusal(reason);
                query.reload();
              } else {
                toast.error(errorMessage(e));
              }
            },
          );
        }}
      >
        <p>{t('cas.retire.lead')}</p>
        <p className="font-mono text-mono break-all">{retiring?.fingerprint}</p>
        <p>{t('cas.retire.effect')}</p>
        {refusal && (
          <p
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
          >
            {t('cas.retire.refused', { reason: refusal })}
          </p>
        )}
      </ConfirmDialog>
    </Page>
  );
}
