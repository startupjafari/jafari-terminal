import { useState } from 'react';
import {
  Clock,
  FolderTree,
  Info,
  KeyRound,
  Link2,
  ListOrdered,
  Power,
  RefreshCw,
  Trash2,
  TriangleAlert,
  Users,
} from 'lucide-react';
import type { ScimTokenIssued } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { useMe } from '../app/session';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { PanelGrid, StatGrid } from '../components/layout';
import { Page, QueryView } from '../components/page';
import { t } from '../i18n';
import { formatAgo, formatTime, nowUnix } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { MetricTile } from '../ui/metric-tile';
import { SectionPanel } from '../ui/section-panel';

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

  const s = query.data;
  return (
    <Page title={t('nav.scim')} subtitle={t('scim.subtitle')}>
      <StatGrid>
        <MetricTile
          icon={Power}
          tone={s?.enabled ? 'success' : 'default'}
          valueTone={s?.enabled ? 'success' : 'default'}
          label={t('scim.status')}
          value={s && (s.enabled ? t('scim.enabled') : t('scim.disabled'))}
          hint={
            s
              ? s.tokenCreatedAt !== null
                ? t('scim.createdAt', { time: formatTime(s.tokenCreatedAt) })
                : t('scim.kpi.statusOffHint')
              : ''
          }
          loading={query.loading}
        />
        <MetricTile
          icon={Users}
          label={t('scim.users')}
          value={s?.users}
          hint={t('scim.kpi.usersHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={FolderTree}
          tone="info"
          label={t('scim.groups')}
          value={s?.groups}
          hint={t('scim.kpi.groupsHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Clock}
          label={t('scim.lastUsed')}
          value={
            s && (s.tokenLastUsedAt === null ? t('time.never') : formatAgo(s.tokenLastUsedAt, now))
          }
          hint={
            s
              ? s.tokenLastUsedAt === null
                ? t('scim.kpi.neverHint')
                : formatTime(s.tokenLastUsedAt)
              : ''
          }
          loading={query.loading}
        />
      </StatGrid>

      {issued && (
        <section
          aria-label={t('scim.token.issuedTitle')}
          className="flex min-w-0 shrink-0 flex-col gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4"
        >
          <p role="alert" className="flex items-start gap-3 text-sm font-medium">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            {t('scim.token.once')}
          </p>
          <CodeBlock value={issued.token} copyLabel={t('scim.token.copy')} className="bg-card" />
          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setIssued(undefined)}>
              {t('scim.token.stored')}
            </Button>
          </div>
        </section>
      )}

      <Alert role="note" variant="info">
        <Info aria-hidden />
        <AlertDescription>{t('scim.setup.limits')}</AlertDescription>
      </Alert>

      <QueryView query={query} skeletonRows={6}>
        {(status) => (
          <PanelGrid fill>
            <SectionPanel
              icon={<Link2 />}
              title={t('scim.url.title')}
              subtitle={t('scim.url.description')}
            >
              <CodeBlock value={status.baseUrl} copyLabel={t('scim.url.copy')} />
            </SectionPanel>
            <SectionPanel
              icon={<KeyRound />}
              title={
                // The badge sits in the title line: the description keeps the whole
                // width, so both headers of the row are one height at 1024 px.
                <span className="flex items-center gap-2">
                  {t('scim.token.title')}
                  {status.enabled ? (
                    <Badge variant="success" className="h-5">
                      {t('scim.token.active')}
                    </Badge>
                  ) : (
                    <Badge variant="secondary" className="h-5">
                      {t('scim.disabled')}
                    </Badge>
                  )}
                </span>
              }
              subtitle={t('scim.token.description')}
            >
              {isOwner ? (
                status.enabled ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Button variant="outline" onClick={() => setConfirm('rotate')}>
                      <RefreshCw aria-hidden />
                      {t('scim.token.rotate')}
                    </Button>
                    <Button variant="outline" onClick={() => setConfirm('delete')}>
                      <Trash2 aria-hidden />
                      {t('scim.token.delete')}
                    </Button>
                  </div>
                ) : (
                  <Button loading={action.busy} onClick={create}>
                    <KeyRound aria-hidden />
                    {t('scim.token.create')}
                  </Button>
                )
              ) : (
                <p className="flex min-h-10 items-center text-sm text-muted-foreground">
                  {t('scim.ownerOnly')}
                </p>
              )}
            </SectionPanel>
            <SetupPanel
              title="Microsoft Entra ID"
              steps={[
                t('scim.setup.entra.1'),
                t('scim.setup.entra.2'),
                t('scim.setup.entra.3'),
                t('scim.setup.entra.4'),
              ]}
            />
            <SetupPanel
              title="Okta"
              steps={[
                t('scim.setup.okta.1'),
                t('scim.setup.okta.2'),
                t('scim.setup.okta.3'),
                t('scim.setup.okta.4'),
              ]}
            />
          </PanelGrid>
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

/**
 * The steps of one IdP as numbered rows. The rows share the height of the card, so
 * the two cards of the row stay even whatever the length of their sentences.
 */
function SetupPanel({ title, steps }: { title: string; steps: readonly string[] }) {
  return (
    <SectionPanel flush icon={<ListOrdered />} title={title} subtitle={t('scim.setup.subtitle')}>
      <ol className="flex flex-1 flex-col divide-y divide-border">
        {steps.map((step, i) => (
          <li key={i} className="flex min-h-14 flex-1 items-center gap-3 px-4 py-2">
            <span
              aria-hidden
              className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground tabular-nums"
            >
              {i + 1}
            </span>
            <span className="min-w-0 text-sm text-pretty break-words">{step}</span>
          </li>
        ))}
      </ol>
    </SectionPanel>
  );
}
