import { useState } from 'react';
import {
  Archive,
  Cpu,
  FileCode,
  History,
  KeyRound,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import type { CaEmergencyRetired, CaInfo } from '@jafari-terminal/shared-types/team';

import { toast } from 'sonner';

import { errorMessage, serverReason } from '../api/errors';
import { useApi } from '../app/api-context';
import { useMe } from '../app/session';
import { CaStateBadge } from '../components/badges';
import { ConfirmDialog } from '../components/confirm-dialog';
import { CodeBlock } from '../components/copy';
import { DataTable, type Column } from '../components/data-table';
import { Field } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { DialogStack, LabelledBlock, MonoValue, StepList } from '../components/infra-bits';
import { DetailsList, StatGrid } from '../components/layout';
import { Page, QueryView } from '../components/page';
import { t, type MessageKey } from '../i18n';
import { caState, isTrusted, openRotation, retireBlockers, type CaKind } from '../lib/ca';
import { formatTime } from '../lib/format';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { useServerTable } from '../lib/use-server-table';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SectionPanel } from '../ui/section-panel';
import { Textarea } from '../ui/textarea';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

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

function signerName(ca: CaInfo): string {
  return ca.signer === 'file' || ca.signer === 'pkcs11'
    ? t(`cas.signer.${ca.signer}` as MessageKey)
    : ca.signer;
}

function SignerBadge({ ca }: { ca: CaInfo }) {
  return <Badge variant={ca.signer === 'pkcs11' ? 'info' : 'warning'}>{signerName(ca)}</Badge>;
}

const caKey = (ca: CaInfo) => ca.id ?? `${ca.kind}/${ca.fingerprint}`;

/** The second line of the state cell: until when it is needed, or when it was retired. */
function stateNote(ca: CaInfo): string {
  const state = caState(ca);
  if (state === 'retired') {
    return ca.retiredAt != null ? t('cas.retiredAt', { time: formatTime(ca.retiredAt) }) : '';
  }
  if (state === 'trust-only') {
    if (retireBlockers(ca).length === 0) return t('cas.retirable');
    return ca.neededUntil
      ? t('cas.neededUntil', { time: formatTime(ca.neededUntil) }).replace(/:$/, '')
      : t('cas.stillNeeded').replace(/:$/, '');
  }
  return t('cas.created', { time: formatTime(ca.createdAt) });
}

/**
 * One kind of CA and its rotation: the CA that signs now, whether a rotation is
 * open, and the button that starts one (the owner only).
 */
function RotationPanel({
  kind,
  cas,
  isOwner,
  onRotate,
}: {
  kind: CaKind;
  cas: readonly CaInfo[];
  isOwner: boolean;
  onRotate: (kind: CaKind) => void;
}) {
  const open = openRotation(cas, kind);
  const signing = cas.find((c) => c.kind === kind && caState(c) === 'signing');
  return (
    <SectionPanel
      title={kindName(kind)}
      icon={<KeyRound />}
      actions={
        <Badge variant={open ? 'warning' : 'secondary'}>
          {open ? t('cas.rotation.badge.open') : t('cas.rotation.badge.none')}
        </Badge>
      }
      footer={
        <>
          <p className="mr-auto min-w-0 flex-1 text-xs leading-4 text-pretty text-muted-foreground">
            {open ? t('cas.rotation.open') : t('cas.rotation.none')}
            {!isOwner && ` ${t('cas.ownerOnly')}`}
          </p>
          {isOwner && (
            <Button variant="outline" disabled={open !== undefined} onClick={() => onRotate(kind)}>
              <RotateCw aria-hidden />
              {t('cas.rotate.action')}
            </Button>
          )}
        </>
      }
    >
      {signing ? (
        <DetailsList
          layout="rows"
          className="-my-2"
          items={[
            {
              label: t('cas.rotation.signing'),
              value: <MonoValue value={signing.fingerprint} copyLabel={t('cas.copyFingerprint')} />,
            },
            { label: t('cas.col.created'), value: formatTime(signing.createdAt) },
            { label: t('cas.col.signer'), value: <SignerBadge ca={signing} /> },
          ]}
        />
      ) : (
        <p className="text-sm text-muted-foreground">{t('cas.rotation.noSigning')}</p>
      )}
    </SectionPanel>
  );
}

/** Why a trust-only CA is still needed, or that it can be retired. */
function RetireNotice({ ca }: { ca: CaInfo }) {
  const blockers = retireBlockers(ca);
  if (blockers.length === 0) {
    return (
      <Alert variant="success" role="note">
        <ShieldCheck aria-hidden />
        <AlertDescription>{t('cas.retirable')}</AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="warning" role="note">
      <TriangleAlert aria-hidden />
      <AlertTitle>
        {ca.neededUntil
          ? t('cas.neededUntil', { time: formatTime(ca.neededUntil) })
          : t('cas.stillNeeded')}
      </AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-4" aria-label={t('cas.blockers')}>
          {blockers.map((b) => (
            <li key={b} className="break-words">
              {b}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** One CA in full, in a modal window: its state, what blocks retiring it, its keys. */
function CaDetailsSheet({
  ca,
  isOwner,
  onClose,
  onRetire,
  onEmergency,
}: {
  ca: CaInfo | undefined;
  isOwner: boolean;
  onClose: () => void;
  onRetire: (ca: CaInfo) => void;
  onEmergency: (ca: CaInfo) => void;
}) {
  const state = ca && caState(ca);
  return (
    <Dialog open={ca !== undefined} onOpenChange={(open) => !open && onClose()}>
      {ca && state && (
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>{kindName(ca.kind)}</DialogTitle>
            <DialogDescription>{t(`cas.state.${state}.hint` as MessageKey)}</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <DetailsList
              layout="rows"
              items={[
                { label: t('cas.col.state'), value: <CaStateBadge state={state} /> },
                { label: t('cas.col.signer'), value: <SignerBadge ca={ca} /> },
                { label: t('cas.col.created'), value: formatTime(ca.createdAt) },
                state === 'retired' &&
                  ca.retiredAt != null && {
                    label: t('cas.col.retired'),
                    value: formatTime(ca.retiredAt),
                  },
              ]}
            />
            {state === 'trust-only' && <RetireNotice ca={ca} />}
            <LabelledBlock label={t('cas.fingerprint')}>
              <CodeBlock value={ca.fingerprint} copyLabel={t('cas.copyFingerprint')} />
            </LabelledBlock>
            {state !== 'retired' && (
              <LabelledBlock label={t('cas.publicKey')}>
                <CodeBlock value={ca.publicKey} copyLabel={t('cas.copyKey')} />
              </LabelledBlock>
            )}
            {ca.signer === 'file' && state === 'signing' && (
              <Alert variant="warning" role="note">
                <TriangleAlert aria-hidden />
                <AlertDescription>{t('cas.fileWarning')}</AlertDescription>
              </Alert>
            )}
          </DialogBody>
          {isOwner && state === 'trust-only' && (
            <DialogFooter className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Button
                variant="outline"
                disabled={retireBlockers(ca).length > 0 || !ca.id}
                onClick={() => onRetire(ca)}
              >
                <Archive aria-hidden />
                {t('cas.retire.action')}
              </Button>
              <Button variant="destructive" disabled={!ca.id} onClick={() => onEmergency(ca)}>
                <ShieldAlert aria-hidden />
                {t('cas.emergency.action')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}

/** What the owner types to confirm an emergency retirement (the same in every language). */
export const EMERGENCY_CONFIRM_WORD = 'RETIRE';

/**
 * Emergency retirement of a previous CA whose key leaked (D-46): a reason and
 * the typed confirmation are required; the CA's fingerprint goes along so the
 * server retires exactly the CA shown. With four-eyes on it is a proposal.
 */
function EmergencyRetireDialog({
  ca,
  onClose,
}: {
  ca: CaInfo;
  onClose: (result?: CaEmergencyRetired | 'pending') => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true, withReason: true });
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [tried, setTried] = useState(false);
  const errors = {
    reason: reason.trim() ? undefined : t('cas.emergency.reasonRequired'),
    typed:
      typed.trim() === EMERGENCY_CONFIRM_WORD
        ? undefined
        : t('cas.emergency.typeMismatch', { word: EMERGENCY_CONFIRM_WORD }),
  };
  const submit = () => {
    setTried(true);
    if (errors.reason || errors.typed || !ca.id) return;
    const id = ca.id;
    let result: CaEmergencyRetired | undefined;
    void action
      .gated(async () => {
        const outcome = await api.emergencyRetireCa(id, {
          reason: reason.trim(),
          fingerprint: ca.fingerprint,
        });
        if (outcome.status === 'applied') result = outcome.value;
        return outcome;
      }, t('cas.emergency.done'))
      .then((r) => {
        if (r === 'applied') onClose(result);
        else if (r === 'pending') onClose('pending');
      });
  };
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('cas.emergency.title', { kind: kindName(ca.kind) })}
      description={t('cas.emergency.description')}
      submitLabel={t('cas.emergency.confirm')}
      submitVariant="destructive"
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
      size="lg"
    >
      <DialogStack>
        <LabelledBlock label={t('cas.fingerprint')}>
          <CodeBlock value={ca.fingerprint} copyLabel={t('cas.copyFingerprint')} />
        </LabelledBlock>
        <Alert variant="destructive" role="note">
          <TriangleAlert aria-hidden />
          <AlertTitle>{t('cas.emergency.effectTitle')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              <li>{t('cas.emergency.effect1')}</li>
              <li>
                {ca.kind === 'host'
                  ? t('cas.emergency.effect2.host')
                  : t('cas.emergency.effect2.user')}
              </li>
              <li>{t('cas.emergency.effect3')}</li>
            </ul>
          </AlertDescription>
        </Alert>
        {retireBlockers(ca).length > 0 && (
          <LabelledBlock label={t('cas.emergency.overridden')}>
            <ul className="list-disc pl-4 text-sm text-muted-foreground">
              {retireBlockers(ca).map((b) => (
                <li key={b} className="break-words">
                  {b}
                </li>
              ))}
            </ul>
          </LabelledBlock>
        )}
        <Field
          label={t('cas.emergency.reason')}
          hint={t('cas.emergency.reasonHint')}
          error={tried ? errors.reason : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Textarea
              id={id}
              rows={3}
              maxLength={500}
              value={reason}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setReason(e.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('cas.emergency.type', { word: EMERGENCY_CONFIRM_WORD })}
          error={tried ? errors.typed : undefined}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              value={typed}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
        </Field>
      </DialogStack>
    </FormDialog>
  );
}

/** What an emergency retirement cut off and what is left for the owner to do by hand. */
function EmergencyResultDialog({
  result,
  onClose,
}: {
  result: CaEmergencyRetired | undefined;
  onClose: () => void;
}) {
  const list = (items: readonly string[]) => (
    <ul className="list-disc pl-4 text-sm">
      {items.map((s) => (
        <li key={s} className="break-words">
          {s}
        </li>
      ))}
    </ul>
  );
  return (
    <Dialog open={result !== undefined} onOpenChange={(open) => !open && onClose()}>
      {result && (
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>{t('cas.emergency.result.title')}</DialogTitle>
            <DialogDescription>{t('cas.emergency.result.description')}</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            {result.manualServers.length > 0 && (
              <Alert variant="warning" role="note">
                <TriangleAlert aria-hidden />
                <AlertTitle>{t('cas.emergency.result.manual')}</AlertTitle>
                <AlertDescription>{list(result.manualServers)}</AlertDescription>
              </Alert>
            )}
            {result.resigned.length > 0 && (
              <LabelledBlock label={t('cas.emergency.result.resigned')}>
                {list(result.resigned)}
              </LabelledBlock>
            )}
            {result.overridden.length > 0 && (
              <LabelledBlock label={t('cas.emergency.result.overridden')}>
                {list(result.overridden)}
              </LabelledBlock>
            )}
            <p className="text-sm text-muted-foreground">{t('cas.emergency.result.next')}</p>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {t('common.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

export function AuthoritiesScreen() {
  const api = useApi();
  const isOwner = useMe().member.role === 'owner';
  // The rotation and OpenSSH dialogs need every CA; the table (the page) pages.
  const query = useQuery(() => api.cas(), 'cas');
  const table = useServerTable({
    key: 'cas:table',
    fetch: (q) => api.pageCas(q),
    initialFilters: {},
  });
  const reloadAll = () => {
    query.reload();
    table.query.reload();
  };
  const [rotating, setRotating] = useState<CaKind>();
  const [retiring, setRetiring] = useState<CaInfo>();
  const [emergency, setEmergency] = useState<CaInfo>();
  const [emergencyDone, setEmergencyDone] = useState<CaEmergencyRetired>();
  const [detailsKey, setDetailsKey] = useState<string>();
  const [refusal, setRefusal] = useState<string>();
  // The rotation of each kind and the OpenSSH setup open in dialogs from the header.
  const [panel, setPanel] = useState<'rotation' | 'setup'>();
  const [retireBusy, setRetireBusy] = useState(false);
  const action = useAction();

  const closeRetire = () => {
    setRetiring(undefined);
    setRefusal(undefined);
  };

  const all = query.data;
  const inState = (state: ReturnType<typeof caState>) => table.count(state);
  const trusted = table.count('trusted');
  const details = all?.find((c) => caKey(c) === detailsKey);
  const rotationOpen = all ? KINDS.some((kind) => openRotation(all, kind)) : false;

  const columns: Column<CaInfo>[] = [
    {
      id: 'kind',
      header: t('cas.col.ca'),
      className: 'w-[26%]',
      sortable: true,
      cell: (ca) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium">{kindName(ca.kind)}</span>
          <span className="truncate text-xs text-muted-foreground">{signerName(ca)}</span>
        </div>
      ),
    },
    {
      id: 'state',
      header: t('cas.col.state'),
      className: 'w-[30%]',
      sortable: true,
      cell: (ca) => (
        <div className="flex min-w-0 flex-col items-start gap-1">
          <CaStateBadge state={caState(ca)} />
          <span className="max-w-full truncate text-xs text-muted-foreground" title={stateNote(ca)}>
            {stateNote(ca)}
          </span>
        </div>
      ),
    },
    {
      id: 'fingerprint',
      header: t('cas.fingerprint'),
      cell: (ca) => <MonoValue value={ca.fingerprint} copyLabel={t('cas.copyFingerprint')} />,
    },
    ...(isOwner
      ? [
          {
            id: 'actions',
            header: <span className="sr-only">{t('common.actions')}</span>,
            className: 'w-24',
            actions: true,
            cell: (ca: CaInfo) =>
              caState(ca) === 'trust-only' ? (
                <div className="flex justify-end gap-1">
                  <IconButton
                    label={t('cas.retire.action')}
                    icon={<Archive />}
                    disabled={retireBlockers(ca).length > 0 || !ca.id}
                    onClick={() => setRetiring(ca)}
                  />
                  <IconButton
                    label={t('cas.emergency.action')}
                    icon={<ShieldAlert />}
                    disabled={!ca.id}
                    onClick={() => setEmergency(ca)}
                  />
                </div>
              ) : null,
          } satisfies Column<CaInfo>,
        ]
      : []),
  ];

  return (
    <Page
      title={t('nav.authorities')}
      subtitle={t('cas.subtitle')}
      actions={
        <>
          <Button variant="outline" disabled={!all} onClick={() => setPanel('setup')}>
            <FileCode aria-hidden />
            {t('cas.setup.open')}
          </Button>
          <Button variant="outline" disabled={!all} onClick={() => setPanel('rotation')}>
            <RotateCw aria-hidden />
            {t('cas.rotation.title')}
            {rotationOpen && (
              <Badge variant="warning" className="ml-0.5">
                {t('cas.rotation.badge.open')}
              </Badge>
            )}
          </Button>
        </>
      }
    >
      <StatGrid>
        <MetricTile
          icon={ShieldCheck}
          tone="success"
          label={t('cas.kpi.signing')}
          value={inState('signing')}
          hint={t('cas.kpi.signingHint')}
          loading={table.query.loading}
        />
        <MetricTile
          icon={RotateCw}
          tone={inState('trust-only') ? 'warning' : 'default'}
          label={t('cas.kpi.trustOnly')}
          value={inState('trust-only')}
          hint={t('cas.kpi.trustOnlyHint')}
          loading={table.query.loading}
        />
        <MetricTile
          icon={History}
          label={t('cas.kpi.retired')}
          value={inState('retired')}
          hint={t('cas.kpi.retiredHint')}
          loading={table.query.loading}
        />
        <MetricTile
          icon={Cpu}
          tone="info"
          label={t('cas.kpi.hsm')}
          value={table.count('hsm')}
          hint={trusted !== undefined ? t('cas.kpi.hsmHint', { n: trusted }) : ''}
          loading={table.query.loading}
        />
      </StatGrid>

      <QueryView
        query={table.query}
        skeletonRows={3}
        skeletonColumns={3}
        isEmpty={(p) => p.unfiltered === 0}
        inTable
        empty={<EmptyState icon={<KeyRound />} title={t('cas.empty')} />}
      >
        {() => (
          <DataTable
            fill
            fixed
            caption={t('cas.list.title')}
            columns={columns}
            rows={table.rows}
            sort={table.sort}
            onSortChange={table.onSortChange}
            pagination={table.pagination}
            busy={table.query.refreshing}
            rowKey={caKey}
            onRowClick={(ca) => setDetailsKey(caKey(ca))}
            rowLabel={(ca) =>
              t('cas.details.open', {
                kind: kindName(ca.kind),
                state: t(`cas.state.${caState(ca)}` as MessageKey),
              })
            }
          />
        )}
      </QueryView>

      {all && (
        <Dialog open={panel === 'rotation'} onOpenChange={(open) => !open && setPanel(undefined)}>
          <DialogContent size="xl">
            <DialogHeader>
              <DialogTitle>{t('cas.rotation.title')}</DialogTitle>
              <DialogDescription>{t('cas.rotation.description')}</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <div className="grid min-w-0 gap-4 md:grid-cols-2">
                {KINDS.map((kind) => (
                  <RotationPanel
                    key={kind}
                    kind={kind}
                    cas={all}
                    isOwner={isOwner}
                    onRotate={setRotating}
                  />
                ))}
              </div>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}

      {all && (
        <Dialog open={panel === 'setup'} onOpenChange={(open) => !open && setPanel(undefined)}>
          <DialogContent size="xl">
            <DialogHeader>
              <DialogTitle>{t('cas.setup.title')}</DialogTitle>
              <DialogDescription>{t('cas.setup.description')}</DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <SectionPanel title={t('cas.sshd.title')} subtitle={t('cas.sshd.description')}>
                <div className="flex flex-col gap-4">
                  <LabelledBlock label="/etc/ssh/sshd_config">
                    <CodeBlock
                      value={SSHD_CONFIG_LINES}
                      copyLabel={t('cas.sshd.copy')}
                      label="/etc/ssh/sshd_config"
                      wrap={false}
                    />
                  </LabelledBlock>
                  <LabelledBlock
                    label="/etc/ssh/jafari-team/user_ca.pub"
                    hint={t('cas.sshd.reload')}
                  >
                    <CodeBlock value={userCaFile(all)} copyLabel={t('cas.sshd.copyUserCa')} />
                  </LabelledBlock>
                </div>
              </SectionPanel>
              <SectionPanel title={t('cas.client.title')} subtitle={t('cas.client.description')}>
                <LabelledBlock label="~/.ssh/known_hosts">
                  <CodeBlock value={knownHostsLines(all)} copyLabel={t('cas.client.copy')} />
                </LabelledBlock>
              </SectionPanel>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}

      <CaDetailsSheet
        ca={details}
        isOwner={isOwner}
        onClose={() => setDetailsKey(undefined)}
        onRetire={(ca) => {
          setDetailsKey(undefined);
          setRetiring(ca);
        }}
        onEmergency={(ca) => {
          setDetailsKey(undefined);
          setEmergency(ca);
        }}
      />

      {emergency && (
        <EmergencyRetireDialog
          ca={emergency}
          onClose={(result) => {
            setEmergency(undefined);
            if (result) {
              reloadAll();
              if (result !== 'pending') setEmergencyDone(result);
            }
          }}
        />
      )}
      <EmergencyResultDialog result={emergencyDone} onClose={() => setEmergencyDone(undefined)} />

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
              if (ok) reloadAll();
            });
        }}
      >
        <p>{t('cas.rotate.lead')}</p>
        <StepList
          steps={[
            t('cas.rotate.step1'),
            t('cas.rotate.step2'),
            rotating === 'host' ? t('cas.rotate.step3.host') : t('cas.rotate.step3.user'),
            t('cas.rotate.step4'),
          ]}
        />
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
              reloadAll();
              toast.success(t('cas.retire.done'));
            },
            (e: unknown) => {
              setRetireBusy(false);
              // The server refuses while the CA is still needed and says why.
              const reason = serverReason(e);
              if (reason) {
                setRefusal(reason);
                reloadAll();
              } else {
                toast.error(errorMessage(e));
              }
            },
          );
        }}
      >
        <p>{t('cas.retire.lead')}</p>
        <p className="rounded-xl border border-border bg-muted/50 px-3.5 py-2 font-mono text-mono break-all text-foreground">
          {retiring?.fingerprint}
        </p>
        <p>{t('cas.retire.effect')}</p>
        {refusal && (
          <Alert variant="destructive">
            <AlertDescription>{t('cas.retire.refused', { reason: refusal })}</AlertDescription>
          </Alert>
        )}
      </ConfirmDialog>
    </Page>
  );
}
