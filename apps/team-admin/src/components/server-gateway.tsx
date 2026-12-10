import { useEffect, useState } from 'react';
import type {
  HostCertificateIssued,
  ServerAccess,
  ServerGatewayInfo,
  ServerGatewaySettings,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import { errorDetails, errorMessage, serverReason } from '../api/errors';
import { useApi } from '../app/api-context';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';
import {
  ED25519_LINE_RE,
  principalsFileCommands,
  SERVER_ACCESS_MODES,
  SSHD_PATHS,
  sshdConfigLines,
} from '../lib/gateway';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Button } from '../ui/button';
import { ErrorState } from '../ui/error-state';
import { LoadingState } from '../ui/loading-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { ToggleSwitch } from '../ui/toggle-switch';
import { CodeBlock, DownloadButton } from './copy';
import { Field, ToggleRow } from './field';
import { FormDialog } from './form-dialog';
import { AccessModeBadge } from './gateway-bits';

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
        </>
      )}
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
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-label">{t('serverGw.access.title')}</legend>
      <Field
        label={t('serverGw.access.label')}
        hint={t(`serverGw.access.${settings.access}.hint` as MessageKey)}
      >
        {({ id, describedBy }) => (
          <Select value={settings.access} onValueChange={(v) => set({ access: v as ServerAccess })}>
            <SelectTrigger id={id} aria-describedby={describedBy} className="w-full max-w-sm">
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
        <p
          role="note"
          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption font-medium"
        >
          {settings.recordSessions ? t('serverGw.both.bypassRecorded') : t('serverGw.both.bypass')}
        </p>
      )}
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
      {settings.access === 'direct' && (settings.recordSessions || settings.allowSftp) && (
        <p className="text-caption text-muted-foreground">{t('serverGw.direct.unused')}</p>
      )}
    </fieldset>
  );
}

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
  return (
    <section className="flex flex-col gap-2" aria-label={t('serverGw.facts')}>
      <p className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
        {t('serverGw.current')} <AccessModeBadge access={info.settings.access} />
        {changed && (
          <>
            → <AccessModeBadge access={access} />
          </>
        )}
      </p>
      {access !== 'direct' && info.usernames.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-label">{t('serverGw.usernames')}</p>
          <CodeBlock value={info.usernames.join('\n')} copyLabel={t('serverGw.copyUsernames')} />
          <p className="text-caption text-muted-foreground">{t('serverGw.usernames.hint')}</p>
        </div>
      )}
      {access !== 'direct' && (
        <p className="text-caption text-muted-foreground">
          {info.agent ? t('serverGw.agent.writes') : t('serverGw.agentless.byHand')}
        </p>
      )}
      {access !== 'direct' && !info.agent && (
        <div className="flex flex-col gap-1">
          <p className="text-label">
            {t('serverGw.principalsFiles', { dir: SSHD_PATHS.principalsDir })}
          </p>
          <CodeBlock
            value={principalsFileCommands(access, info.principals, server.osUsers)}
            copyLabel={t('serverGw.copyCommands')}
            label={t('serverGw.principalsFiles', { dir: SSHD_PATHS.principalsDir })}
            wrap={false}
          />
          {changed && (
            <p className="text-caption text-muted-foreground">{t('serverGw.afterSave')}</p>
          )}
        </div>
      )}
    </section>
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
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-label">{t('serverGw.hostCert.title')}</legend>
      <p className="text-caption text-muted-foreground">
        {info.agent ? t('serverGw.hostCert.agent') : t('serverGw.hostCert.description')}
      </p>
      {issued ? (
        <div className="flex flex-col gap-3">
          <p
            role="status"
            className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body"
          >
            {t('serverGw.hostCert.once', {
              serial: issued.serial,
              time: formatTime(issued.validBefore),
            })}
          </p>
          <div className="flex flex-col gap-1">
            <p className="text-label">
              {t('serverGw.hostCert.certificate', { path: SSHD_PATHS.hostCertificate })}
            </p>
            <CodeBlock value={issued.certificate} copyLabel={t('serverGw.hostCert.copy')} />
            <div>
              <DownloadButton
                value={issued.certificate}
                filename="ssh_host_ed25519_key-cert.pub"
                label={t('serverGw.hostCert.download')}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-label">{t('serverGw.hostCert.sshd')}</p>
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
            <p className="text-caption text-muted-foreground">{t('serverGw.hostCert.reload')}</p>
          </div>
        </div>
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
                size="sm"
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
            <p role="alert" className="text-body text-destructive">
              {error}
            </p>
          )}
          <div>
            <Button type="button" variant="outline" loading={busy} onClick={() => void sign()}>
              {t('serverGw.hostCert.sign')}
            </Button>
          </div>
        </>
      )}
    </fieldset>
  );
}
