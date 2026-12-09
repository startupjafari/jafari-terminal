import { useState } from 'react';
import { Ban } from 'lucide-react';
import type {
  Device,
  Member,
  Revocation,
  RevocationKind,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { Page, QueryView } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';

const KINDS: readonly RevocationKind[] = ['certificate', 'device', 'member'];

interface Lookup {
  members: readonly Member[];
  devices: readonly Device[];
}

/** Human name of a revocation target: login, «device (owner)» or the serial. */
export function targetLabel(r: Pick<Revocation, 'kind' | 'target'>, lookup: Lookup): string {
  if (r.kind === 'member') {
    return lookup.members.find((m) => m.id === r.target)?.login ?? r.target;
  }
  if (r.kind === 'device') {
    const device = lookup.devices.find((d) => d.id === r.target);
    if (!device) return r.target;
    const owner = lookup.members.find((m) => m.id === device.memberId)?.login;
    return owner ? `${device.name} (${owner})` : device.name;
  }
  return `#${r.target}`;
}

export function RevocationsScreen() {
  const api = useApi();
  const query = useQuery(async () => {
    const [revocations, members, devices, trust] = await Promise.all([
      api.listRevocations(),
      api.listMembers(),
      api.listDevices(),
      api.trust(),
    ]);
    return {
      revocations: [...revocations].sort((a, b) => b.at - a.at),
      members,
      devices,
      trust,
    };
  }, 'revocations');
  const [revoking, setRevoking] = useState(false);
  const lookup: Lookup = { members: query.data?.members ?? [], devices: query.data?.devices ?? [] };

  const columns: Column<Revocation>[] = [
    {
      id: 'at',
      header: t('revocations.col.at'),
      className: 'whitespace-nowrap',
      cell: (r) => formatTime(r.at),
    },
    {
      id: 'kind',
      header: t('revocations.col.kind'),
      cell: (r) => <Badge variant="outline">{t(`revocations.kind.${r.kind}` as MessageKey)}</Badge>,
    },
    {
      id: 'target',
      header: t('revocations.col.target'),
      cell: (r) => (
        <div>
          <p className="font-medium">{targetLabel(r, lookup)}</p>
          {r.kind !== 'certificate' && (
            <p className="font-mono text-mono text-muted-foreground">{r.target}</p>
          )}
        </div>
      ),
    },
    { id: 'reason', header: t('revocations.col.reason'), cell: (r) => r.reason || '—' },
    {
      id: 'by',
      header: t('revocations.col.by'),
      cell: (r) =>
        r.byMemberId
          ? (lookup.members.find((m) => m.id === r.byMemberId)?.login ?? r.byMemberId)
          : t('revocations.bySystem'),
    },
    {
      id: 'krl',
      header: t('revocations.col.krl'),
      cell: (r) => <span className="font-mono text-mono">{r.krlVersion}</span>,
    },
  ];

  return (
    <Page
      title={t('nav.revocations')}
      subtitle={
        query.data
          ? t('revocations.subtitle.krl', { n: query.data.trust.krlVersion })
          : t('revocations.subtitle')
      }
      actions={
        <Button variant="destructive" onClick={() => setRevoking(true)} disabled={!query.data}>
          <Ban aria-hidden />
          {t('revocations.add')}
        </Button>
      }
    >
      <p className="text-caption text-muted-foreground">{t('revocations.explain')}</p>
      <QueryView
        query={query}
        isEmpty={(d) => d.revocations.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<Ban />}
            title={t('revocations.empty.title')}
            description={t('revocations.empty.description')}
          />
        }
      >
        {(d) => (
          <DataTable
            caption={t('nav.revocations')}
            columns={columns}
            rows={d.revocations}
            rowKey={(r) => r.id}
          />
        )}
      </QueryView>
      {revoking && query.data && (
        <RevokeDialog
          lookup={lookup}
          onClose={(done) => {
            setRevoking(false);
            if (done) query.reload();
          }}
        />
      )}
    </Page>
  );
}

function RevokeDialog({ lookup, onClose }: { lookup: Lookup; onClose: (done: boolean) => void }) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [kind, setKind] = useState<RevocationKind>('certificate');
  const [serial, setSerial] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [memberId, setMemberId] = useState('');
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);

  const target = kind === 'certificate' ? serial.trim() : kind === 'device' ? deviceId : memberId;
  const errors = {
    target:
      kind === 'certificate'
        ? /^\d+$/.test(target)
          ? undefined
          : t('revocations.form.serialInvalid')
        : target
          ? undefined
          : t('common.required'),
    reason: reason.trim() ? undefined : t('revocations.form.reasonRequired'),
  };

  const submit = () => {
    setTried(true);
    if (errors.target || errors.reason) return;
    void action
      .run(() => api.revoke({ kind, target, reason: reason.trim() }), t('revocations.done'))
      .then((ok) => ok && onClose(true));
  };

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      title={t('revocations.add')}
      description={t('revocations.form.description')}
      submitLabel={t('revocations.form.submit')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <Field
        label={t('revocations.form.kind')}
        hint={t(`revocations.kind.${kind}.hint` as MessageKey)}
      >
        {({ id, describedBy }) => (
          <Select value={kind} onValueChange={(v) => setKind(v as RevocationKind)}>
            <SelectTrigger id={id} aria-describedby={describedBy}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {t(`revocations.kind.${k}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>
      {kind === 'certificate' && (
        <Field
          label={t('revocations.form.serial')}
          hint={t('revocations.form.serialHint')}
          error={tried ? errors.target : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={serial}
              inputMode="numeric"
              autoComplete="off"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className="font-mono"
              onChange={(e) => setSerial(e.target.value.replace(/\D/g, ''))}
            />
          )}
        </Field>
      )}
      {kind === 'device' && (
        <Field label={t('revocations.form.device')} error={tried ? errors.target : undefined}>
          {({ id, invalid }) => (
            <Select value={deviceId} onValueChange={setDeviceId}>
              <SelectTrigger id={id} aria-invalid={invalid || undefined}>
                <SelectValue placeholder={t('revocations.form.pick')} />
              </SelectTrigger>
              <SelectContent>
                {lookup.devices.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {targetLabel({ kind: 'device', target: d.id }, lookup)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
      {kind === 'member' && (
        <Field label={t('revocations.form.member')} error={tried ? errors.target : undefined}>
          {({ id, invalid }) => (
            <Select value={memberId} onValueChange={setMemberId}>
              <SelectTrigger id={id} aria-invalid={invalid || undefined}>
                <SelectValue placeholder={t('revocations.form.pick')} />
              </SelectTrigger>
              <SelectContent>
                {lookup.members.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.displayName} ({m.login})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
      <Field
        label={t('revocations.col.reason')}
        hint={t('revocations.form.reasonHint')}
        error={tried ? errors.reason : undefined}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            rows={2}
            value={reason}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
      <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-caption">
        {t('revocations.form.warning')}
      </p>
    </FormDialog>
  );
}
