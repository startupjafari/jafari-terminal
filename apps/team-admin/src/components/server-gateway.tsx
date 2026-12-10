import { Fragment, useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type {
  HostCertificateIssued,
  ServerAccess,
  ServerGatewayInfo,
  ServerGatewaySettings,
  ServerPreparation,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { errorDetails, errorMessage, isApiError, serverReason } from '../api/errors';
import { useApi } from '../app/api-context';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';
import {
  ED25519_LINE_RE,
  preparePlanCommand,
  principalsFileCommands,
  SERVER_ACCESS_MODES,
  SSHD_PATHS,
  sshdConfigLines,
} from '../lib/gateway';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { ErrorState } from '../ui/error-state';
import { LoadingState } from '../ui/loading-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableScroll,
} from '../ui/table';
import { Textarea } from '../ui/textarea';
import { ToggleSwitch } from '../ui/toggle-switch';
import { CodeBlock, DownloadButton } from './copy';
import { Field, ToggleRow } from './field';
import { FormDialog } from './form-dialog';
import { AccessModeBadge } from './gateway-bits';
import { DialogStack, FormSection, LabelledBlock } from './infra-bits';
import { DetailsList } from './layout';

/**
 * Gateway settings of one server (`GET/PUT /admin/servers/{id}/gateway`,
 * TD-030) and, for a server without an agent, its host certificate
 * (`POST …/host-certificate`, TD-034). Kept apart from the server form: the
 * contract stores them apart so an older console cannot reset them.
 */
export function ServerGatewayDialog({
  server,
  onClose,
}: {
  server: TeamServer;
  onClose: () => void;
}) {
  const api = useApi();
  const query = useQuery(() => api.getServerGateway(server.id), `server-gateway-${server.id}`);
  const action = useAction({ inlineError: true, withReason: true });
  const [settings, setSettings] = useState<ServerGatewaySettings>();
  const info = query.data;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (info) setSettings(info.settings);
  }, [info]);

  const dirty =
    settings !== undefined &&
    info !== undefined &&
    JSON.stringify(settings) !== JSON.stringify(info.settings);

  const save = () => {
    if (!settings) return;
    void action
      .run(
        () => api.saveServerGateway(server.id, settings),
        t('serverGw.saved', { name: server.name }),
      )
      .then((ok) => ok && onClose());
  };

  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={t('serverGw.title', { name: server.name })}
      description={t('serverGw.description')}
      submitLabel={t('common.save')}
      hideSubmit={!settings}
      busy={action.busy}
      error={action.error}
      onSubmit={() => (dirty ? save() : onClose())}
    >
      <DialogStack>
        {query.loading ? (
          <LoadingState variant="rows" rows={4} columns={2} />
        ) : !info || !settings ? (
          <ErrorState
            message={errorMessage(query.error)}
            details={errorDetails(query.error)}
            onRetry={query.reload}
          />
        ) : (
          <>
            <AccessEditor settings={settings} onChange={setSettings} />
            <ServerGatewayFacts info={info} access={settings.access} server={server} />
            <HostCertificateSection server={server} info={info} access={settings.access} />
            {!info.agent && <ServerPreparationSection server={server} />}
          </>
        )}
      </DialogStack>
    </FormDialog>
  );
}

export function AccessEditor({
  settings,
  onChange,
}: {
  settings: ServerGatewaySettings;
  onChange: (next: ServerGatewaySettings) => void;
}) {
  const set = (patch: Partial<ServerGatewaySettings>) => onChange({ ...settings, ...patch });
  const bypass = settings.access === 'both';
  return (
    <FormSection title={t('serverGw.access.title')}>
      <Field
        label={t('serverGw.access.label')}
        hint={t(`serverGw.access.${settings.access}.hint` as MessageKey)}
      >
        {({ id, describedBy }) => (
          <Select value={settings.access} onValueChange={(v) => set({ access: v as ServerAccess })}>
            <SelectTrigger id={id} aria-describedby={describedBy} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SERVER_ACCESS_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t(`serverGw.access.${mode}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>
      {bypass && (
        <Alert variant="warning" role="note">
          <TriangleAlert aria-hidden />
          <AlertDescription>
            {settings.recordSessions
              ? t('serverGw.both.bypassRecorded')
              : t('serverGw.both.bypass')}
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-col divide-y divide-border rounded-xl border border-border px-4">
        <ToggleRow
          htmlFor="server-gw-record"
          label={t('serverGw.record.label')}
          description={t('serverGw.record.description')}
          control={
            <ToggleSwitch
              id="server-gw-record"
              checked={settings.recordSessions}
              onChange={(v) => set({ recordSessions: v })}
            />
          }
        />
        <ToggleRow
          htmlFor="server-gw-sftp"
          label={t('serverGw.sftp.label')}
          description={t('serverGw.sftp.description')}
          control={
            <ToggleSwitch
              id="server-gw-sftp"
              checked={settings.allowSftp}
              onChange={(v) => set({ allowSftp: v })}
            />
          }
        />
      </div>
      {settings.access === 'direct' && (settings.recordSessions || settings.allowSftp) && (
        <p className={HINT}>{t('serverGw.direct.unused')}</p>
      )}
    </FormSection>
  );
}

/** A caption line under a block: 12 px, muted, balanced wrapping. */
const HINT = 'text-xs leading-4 text-pretty text-muted-foreground';

function ServerGatewayFacts({
  info,
  access,
  server,
}: {
  info: ServerGatewayInfo;
  access: ServerAccess;
  server: TeamServer;
}) {
  const changed = access !== info.settings.access;
  const files = t('serverGw.principalsFiles', { dir: SSHD_PATHS.principalsDir });
  return (
    <FormSection
      title={t('serverGw.facts')}
      description={
        access !== 'direct'
          ? info.agent
            ? t('serverGw.agent.writes')
            : t('serverGw.agentless.byHand')
          : undefined
      }
      actions={
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          {t('serverGw.current')}
          <AccessModeBadge access={info.settings.access} />
          {changed && (
            <>
              <span aria-hidden>→</span>
              <AccessModeBadge access={access} />
            </>
          )}
        </span>
      }
    >
      {access === 'direct' && <p className={HINT}>{t('serverGw.access.direct.hint')}</p>}
      {access !== 'direct' && info.usernames.length > 0 && (
        <LabelledBlock label={t('serverGw.usernames')} hint={t('serverGw.usernames.hint')}>
          <CodeBlock value={info.usernames.join('\n')} copyLabel={t('serverGw.copyUsernames')} />
        </LabelledBlock>
      )}
      {access !== 'direct' && !info.agent && (
        <LabelledBlock label={files} hint={changed ? t('serverGw.afterSave') : undefined}>
          <CodeBlock
            value={principalsFileCommands(access, info.principals, server.osUsers)}
            copyLabel={t('serverGw.copyCommands')}
            label={files}
            wrap={false}
          />
        </LabelledBlock>
      )}
    </FormSection>
  );
}

/** Host certificate of a server without an agent: shown once, with the sshd lines. */
export function HostCertificateSection({
  server,
  info,
  access,
}: {
  server: TeamServer;
  info: ServerGatewayInfo;
  access: ServerAccess;
}) {
  const api = useApi();
  const [key, setKey] = useState('');
  const [tried, setTried] = useState(false);
  const [issued, setIssued] = useState<HostCertificateIssued>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const keyError = ED25519_LINE_RE.test(key.trim()) ? undefined : t('serverGw.hostCert.keyInvalid');

  const sign = async () => {
    setTried(true);
    if (keyError) return;
    setBusy(true);
    setError(undefined);
    try {
      setIssued(await api.signHostCertificate(server.id, { hostPublicKey: key.trim() }));
      setKey('');
    } catch (e) {
      // The server's own reason matters here (an enrolled agent: 409).
      const reason = serverReason(e);
      setError(reason ? `${errorMessage(e)} (${reason})` : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormSection
      title={t('serverGw.hostCert.title')}
      description={info.agent ? t('serverGw.hostCert.agent') : t('serverGw.hostCert.description')}
    >
      {issued ? (
        <>
          <Alert variant="warning" role="status">
            <TriangleAlert aria-hidden />
            <AlertDescription>
              {t('serverGw.hostCert.once', {
                serial: issued.serial,
                time: formatTime(issued.validBefore),
              })}
            </AlertDescription>
          </Alert>
          <LabelledBlock
            label={t('serverGw.hostCert.certificate', { path: SSHD_PATHS.hostCertificate })}
          >
            <CodeBlock value={issued.certificate} copyLabel={t('serverGw.hostCert.copy')} />
            <div className="flex justify-end">
              <DownloadButton
                value={issued.certificate}
                filename="ssh_host_ed25519_key-cert.pub"
                label={t('serverGw.hostCert.download')}
              />
            </div>
          </LabelledBlock>
          <LabelledBlock label={t('serverGw.hostCert.sshd')} hint={t('serverGw.hostCert.reload')}>
            <CodeBlock
              value={sshdConfigLines()}
              copyLabel={t('serverGw.hostCert.copySshd')}
              label={t('serverGw.hostCert.sshd')}
              wrap={false}
            />
            {access !== 'direct' && (
              <CodeBlock
                value={principalsFileCommands(access, info.principals, server.osUsers)}
                copyLabel={t('serverGw.copyCommands')}
                label={t('serverGw.principalsFiles', { dir: SSHD_PATHS.principalsDir })}
                wrap={false}
              />
            )}
          </LabelledBlock>
        </>
      ) : (
        <>
          <Field
            label={t('serverGw.hostCert.key')}
            hint={t('serverGw.hostCert.keyHint')}
            error={tried ? keyError : undefined}
          >
            {({ id, describedBy, invalid }) => (
              <Textarea
                id={id}
                rows={2}
                value={key}
                spellCheck={false}
                placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… root@host"
                className="font-mono text-mono"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                onChange={(e) => setKey(e.target.value)}
              />
            )}
          </Field>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="flex justify-end">
            <Button type="button" variant="outline" loading={busy} onClick={() => void sign()}>
              {t('serverGw.hostCert.sign')}
            </Button>
          </div>
        </>
      )}
    </FormSection>
  );
}

/**
 * «Prepare without the agent» (TD-041, ADMIN_GUIDE §29): read-only help for a
 * server without an agent. The administrator's Terminal does the work over
 * their own SSH login; this block only shows what it would install, from the
 * same public bundle Terminal reads (`GET /admin/servers/{id}/prepare`), and
 * the command to see the plan. It signs nothing and changes nothing: the
 * host certificate is the section above. A server without the route (`404`)
 * has no such block.
 */
export function ServerPreparationSection({ server }: { server: TeamServer }) {
  const api = useApi();
  const query = useQuery(async (): Promise<ServerPreparation | null> => {
    try {
      return await api.serverPreparation(server.id);
    } catch (e) {
      if (isApiError(e) && e.status === 404) return null;
      throw e;
    }
  }, `server-prepare-${server.id}`);
  const plan = query.data;
  if (plan === null) return null;
  // A path may wrap only after a slash, never in the middle of a name.
  const path = (value: string) => (
    <span className="font-mono text-mono text-foreground">
      {value.split('/').map((part, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <>
              /<wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </span>
  );

  return (
    <FormSection
      title={t('serverPrep.title')}
      description={t('serverPrep.description')}
      actions={
        plan && (
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {t('serverPrep.mode')}
            <AccessModeBadge access={plan.access} />
          </span>
        )
      }
    >
      {query.loading ? (
        <LoadingState variant="rows" rows={3} columns={2} />
      ) : !plan ? (
        <ErrorState
          message={errorMessage(query.error)}
          details={errorDetails(query.error)}
          onRetry={query.reload}
        />
      ) : (
        <>
          <LabelledBlock label={t('serverPrep.installs')}>
            <DetailsList
              layout="rows"
              className="rounded-xl border border-border px-4"
              items={[
                {
                  label: path(SSHD_PATHS.userCa),
                  value: t('serverPrep.userCas', { n: plan.userCas.length }),
                },
                {
                  label: path(`${SSHD_PATHS.principalsDir}/`),
                  value:
                    plan.principals.length > 0
                      ? t('serverPrep.principals', { n: plan.principals.length })
                      : t('serverPrep.principalsNone'),
                },
                { label: path(SSHD_PATHS.krl), value: t('serverPrep.krl', { n: plan.krlVersion }) },
                {
                  label: path(SSHD_PATHS.hostCertificate),
                  value: t('serverPrep.hostCert', { host: plan.host }),
                },
                { label: path(SSHD_PATHS.configDropIn), value: t('serverPrep.config') },
              ]}
            />
          </LabelledBlock>
          {plan.principals.length > 0 && (
            <TableScroll className="rounded-xl border border-border">
              <Table>
                <caption className="sr-only">{t('serverPrep.principalsTable')}</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-2/5">{t('serverPrep.col.user')}</TableHead>
                    <TableHead>{t('serverPrep.col.principals')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {plan.principals.map((u) => (
                    <TableRow key={u.user}>
                      <TableCell className="font-mono text-mono">{u.user}</TableCell>
                      <TableCell className="font-mono text-mono break-all">
                        {u.principals.join(', ')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableScroll>
          )}
          <LabelledBlock label={t('serverPrep.how')} hint={t('serverPrep.howHint')}>
            <CodeBlock
              value={preparePlanCommand(plan.serverName)}
              copyLabel={t('serverPrep.copyCommand')}
              label={t('serverPrep.how')}
              wrap={false}
            />
          </LabelledBlock>
        </>
      )}
    </FormSection>
  );
}
