import { useState } from 'react';
import { KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import type { ScimTokenIssued } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe } from '../app/session';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { Page, QueryView, Section } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { MetricCard } from '../ui/metric-card';

/**
 * SCIM provisioning (ADMIN_GUIDE §17): status for admins, the token for the
 * owner. The token is answered once; the server keeps only its hash.
 */
export function ScimScreen() {
  const api = useApi();
  const isOwner = useMe().member.role === 'owner';
  const query = useQuery(() => api.scimStatus(), 'scim');
  const [issued, setIssued] = useState<ScimTokenIssued>();
  const [confirm, setConfirm] = useState<'rotate' | 'delete'>();
  const action = useAction({ withReason: true });
  const now = nowUnix();

  const create = () =>
    void action
      .run(async () => setIssued(await api.createScimToken()), t('scim.token.created'))
      .then((ok) => {
        setConfirm(undefined);
        if (ok) query.reload();
      });

  return (
    <Page title={t('nav.scim')} subtitle={t('scim.subtitle')}>
      <QueryView query={query} skeletonRows={3}>
        {(s) => (
          <>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
              <MetricCard
                label={t('scim.status')}
                value={s.enabled ? t('scim.enabled') : t('scim.disabled')}
                tone={s.enabled ? 'success' : 'default'}
              />
              <MetricCard label={t('scim.users')} value={s.users} />
              <MetricCard label={t('scim.groups')} value={s.groups} />
              <MetricCard
                label={t('scim.lastUsed')}
                value={
                  s.tokenLastUsedAt === null ? t('time.never') : formatAgo(s.tokenLastUsedAt, now)
                }
                secondary={
                  s.tokenCreatedAt !== null
                    ? t('scim.createdAt', { time: formatTime(s.tokenCreatedAt) })
                    : undefined
                }
              />
            </div>

            {issued && (
              <section
                aria-label={t('scim.token.issuedTitle')}
                className="flex flex-col gap-2 rounded-xl border-2 border-warning bg-warning/10 p-3"
              >
                <p role="alert" className="text-body font-medium">
                  {t('scim.token.once')}
                </p>
                <CodeBlock value={issued.token} copyLabel={t('scim.token.copy')} />
                <div>
                  <Button variant="outline" onClick={() => setIssued(undefined)}>
                    {t('scim.token.stored')}
                  </Button>
                </div>
              </section>
            )}

            <Section title={t('scim.url.title')} description={t('scim.url.description')}>
              <CodeBlock value={s.baseUrl} copyLabel={t('scim.url.copy')} />
            </Section>

            <Section title={t('scim.token.title')} description={t('scim.token.description')}>
              {isOwner ? (
                <div className="flex flex-wrap items-center gap-2">
                  {s.enabled ? (
                    <>
                      <Badge variant="success">{t('scim.token.active')}</Badge>
                      <Button variant="outline" onClick={() => setConfirm('rotate')}>
                        <RefreshCw aria-hidden />
                        {t('scim.token.rotate')}
                      </Button>
                      <Button variant="outline" onClick={() => setConfirm('delete')}>
                        <Trash2 aria-hidden />
                        {t('scim.token.delete')}
                      </Button>
                    </>
                  ) : (
                    <Button loading={action.busy} onClick={create}>
                      <KeyRound aria-hidden />
                      {t('scim.token.create')}
                    </Button>
                  )}
                </div>
              ) : (
                <p className="text-caption text-muted-foreground">{t('scim.ownerOnly')}</p>
              )}
            </Section>

            <Section title={t('scim.setup.title')}>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-3">
                <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3">
                  <p className="text-heading">Microsoft Entra ID</p>
                  <ol className="list-decimal pl-5 text-caption text-muted-foreground">
                    <li>{t('scim.setup.entra.1')}</li>
                    <li>{t('scim.setup.entra.2')}</li>
                    <li>{t('scim.setup.entra.3')}</li>
                    <li>{t('scim.setup.entra.4')}</li>
                  </ol>
                </div>
                <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3">
                  <p className="text-heading">Okta</p>
                  <ol className="list-decimal pl-5 text-caption text-muted-foreground">
                    <li>{t('scim.setup.okta.1')}</li>
                    <li>{t('scim.setup.okta.2')}</li>
                    <li>{t('scim.setup.okta.3')}</li>
                    <li>{t('scim.setup.okta.4')}</li>
                  </ol>
                </div>
              </div>
              <p className="text-caption text-muted-foreground">{t('scim.setup.limits')}</p>
            </Section>
          </>
        )}
      </QueryView>

      <ConfirmDialog
        open={confirm === 'rotate'}
        onOpenChange={(open) => !open && setConfirm(undefined)}
        title={t('scim.token.rotate.title')}
        confirmLabel={t('scim.token.rotate')}
        busy={action.busy}
        onConfirm={create}
      >
        <p>{t('scim.token.rotate.effect')}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(open) => !open && setConfirm(undefined)}
        title={t('scim.token.delete.title')}
        confirmLabel={t('scim.token.delete')}
        destructive
        busy={action.busy}
        onConfirm={() =>
          void action
            .run(() => api.deleteScimToken(), t('scim.token.deleted'))
            .then((ok) => {
              setConfirm(undefined);
              if (ok) {
                setIssued(undefined);
                query.reload();
              }
            })
        }
      >
        <p>{t('scim.token.delete.effect')}</p>
      </ConfirmDialog>
    </Page>
  );
}
