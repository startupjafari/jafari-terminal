import { useState, type ReactNode } from 'react';
import { CheckCircle2, Download, Repeat, XCircle } from 'lucide-react';
import type {
  CertFile,
  CertInfo,
  ConvertKind,
  HostnameCheck,
  KeyMatch,
  VerifyReport,
} from '@jafari-terminal/shared-types';

import { Button } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { saveFile } from '../../../ipc/dialog';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { certsApi } from './api';
import type { CertsCtx } from './context';
import { verifyCodeKey } from './explain';
import { conversionNeeds, conversionsFor, isAbsPath, suggestOutput } from './model';
import { useLatest } from './useLatest';

function Tool({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <p className="text-label">{title}</p>
      {children}
    </div>
  );
}

function Verdict({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <p
      role="status"
      className={`flex items-start gap-1.5 text-body ${ok ? 'text-success' : 'text-destructive'}`}
    >
      {ok ? (
        <CheckCircle2 aria-hidden className="mt-0.5 size-(--icon) shrink-0" />
      ) : (
        <XCircle aria-hidden className="mt-0.5 size-(--icon) shrink-0" />
      )}
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

/** Chain of trust against the server's trust store (or a CA file). */
function VerifyTool({
  ctx,
  path,
  onVerified,
}: {
  ctx: CertsCtx;
  path: string;
  /** The report, for the details' «состояние проверки». */
  onVerified?: (r: VerifyReport) => void;
}) {
  const [ca, setCa] = useState('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const latest = useLatest();
  const run = async () => {
    const id = latest.begin();
    setBusy(true);
    try {
      const r = await certsApi.verify(ctx.sessionId, path, ca.trim() || null, ctx.sudo);
      if (latest.isCurrent(id)) {
        setReport(r);
        onVerified?.(r);
      }
    } catch (e) {
      if (latest.isCurrent(id)) toast.error(describeError(e));
    } finally {
      if (latest.isCurrent(id)) setBusy(false);
    }
  };
  return (
    <Tool title={t('certs.verify.title')}>
      <div className="flex gap-2">
        <Input
          size="sm"
          aria-label={t('certs.verify.caFile')}
          placeholder={t('certs.verify.caFile')}
          className="font-mono"
          value={ca}
          onChange={(e) => setCa(e.target.value)}
        />
        <Button
          size="sm"
          variant="primary"
          busy={busy}
          disabled={!!ca.trim() && !isAbsPath(ca.trim())}
          onClick={() => void run()}
        >
          {t('certs.verify.run')}
        </Button>
      </div>
      {report?.state === 'noTool' && (
        <p className="text-caption text-muted-foreground">{t('certs.noOpenssl')}</p>
      )}
      {report?.state === 'ok' && <Verdict ok>{t('certs.verify.ok')}</Verdict>}
      {report?.state === 'failed' && (
        <ErrorState
          variant="inline"
          title={t('certs.verify.failed')}
          message={
            report.issues.length > 0 ? (
              <ul className="flex flex-col gap-0.5">
                {report.issues.map((i, n) => (
                  <li key={n}>
                    {t('certs.verify.depth', { n: i.depth })}: {t(verifyCodeKey(i.code))}
                  </li>
                ))}
              </ul>
            ) : (
              report.message
            )
          }
          details={[
            ...report.issues.map(
              (i) =>
                `#${i.code} · depth ${i.depth}: ${i.message}${i.subject ? ` (${i.subject})` : ''}`,
            ),
            ...(report.message ? [report.message] : []),
          ].join('\n')}
        />
      )}
    </Tool>
  );
}

/** RFC 6125 host name check of the selected certificate (done locally). */
function HostnameTool({ cert }: { cert: CertInfo }) {
  const [host, setHost] = useState('');
  const [res, setRes] = useState<HostnameCheck | null>(null);
  const latest = useLatest();
  const run = async () => {
    const id = latest.begin();
    try {
      const r = await certsApi.checkHostname(cert.pem, host.trim());
      if (latest.isCurrent(id)) setRes(r);
    } catch (e) {
      if (latest.isCurrent(id)) toast.error(describeError(e));
    }
  };
  return (
    <Tool title={t('certs.hostname.title')}>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (host.trim()) void run();
        }}
      >
        <Input
          size="sm"
          aria-label={t('certs.hostname.host')}
          placeholder="www.example.com"
          className="font-mono"
          value={host}
          onChange={(e) => {
            setHost(e.target.value);
            setRes(null);
          }}
        />
        <Button size="sm" type="submit" disabled={!host.trim()}>
          {t('certs.hostname.run')}
        </Button>
      </form>
      {res && (
        <Verdict ok={res.matches}>
          {res.matches
            ? t('certs.hostname.matches', { name: res.matchedBy ?? '' })
            : t('certs.hostname.noMatch', { host: res.host })}
          {res.legacyCommonName && ` ${t('certs.hostname.legacy')}`}
        </Verdict>
      )}
    </Tool>
  );
}

const KEY_STATE: Record<KeyMatch['state'], MessageKey> = {
  matches: 'certs.key.matches',
  mismatch: 'certs.key.mismatch',
  wrongPassword: 'certs.key.wrongPassword',
  keyDenied: 'certs.key.denied',
  noTool: 'certs.noOpenssl',
  error: 'certs.key.error',
};

/** Private key ↔ certificate: public keys compared on the server. */
function KeyMatchTool({ ctx, path }: { ctx: CertsCtx; path: string }) {
  const [key, setKey] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<KeyMatch | null>(null);
  const latest = useLatest();
  const run = async () => {
    const id = latest.begin();
    setBusy(true);
    try {
      const r = await certsApi.keyMatch(
        ctx.sessionId,
        path,
        key.trim(),
        password || null,
        ctx.sudo,
      );
      if (latest.isCurrent(id)) {
        setRes(r);
        setPassword('');
      }
    } catch (e) {
      if (latest.isCurrent(id)) toast.error(describeError(e));
    } finally {
      if (latest.isCurrent(id)) setBusy(false);
    }
  };
  return (
    <Tool title={t('certs.key.title')}>
      <div className="flex flex-wrap gap-2">
        <Input
          size="sm"
          aria-label={t('certs.key.path')}
          placeholder={t('certs.key.path')}
          className="min-w-48 flex-1 font-mono"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <Input
          size="sm"
          type="password"
          autoComplete="off"
          aria-label={t('certs.key.password')}
          placeholder={t('certs.key.password')}
          className="w-40"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button size="sm" busy={busy} disabled={!isAbsPath(key.trim())} onClick={() => void run()}>
          {t('certs.key.run')}
        </Button>
      </div>
      {res && (
        <Verdict ok={res.state === 'matches'}>
          {t(KEY_STATE[res.state])}
          {res.message && ` (${res.message})`}
        </Verdict>
      )}
    </Tool>
  );
}

const CONVERT_LABEL: Record<ConvertKind, MessageKey> = {
  pemToDer: 'certs.convert.pemToDer',
  derToPem: 'certs.convert.derToPem',
  pkcs12ToPem: 'certs.convert.pkcs12ToPem',
  pemToPkcs12: 'certs.convert.pemToPkcs12',
  jksToPkcs12: 'certs.convert.jksToPkcs12',
};

/** Converts the file into a NEW file on the server (never overwrites). */
export function ConvertDialog({
  ctx,
  input,
  kinds,
  onClose,
}: {
  ctx: CertsCtx;
  input: string;
  kinds: ConvertKind[];
  onClose: () => void;
}) {
  const [kind, setKind] = useState<ConvertKind>(kinds[0]!);
  const [output, setOutput] = useState(suggestOutput(input, kinds[0]!));
  const [key, setKey] = useState('');
  const [password, setPassword] = useState('');
  const [keyPassword, setKeyPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needs = conversionNeeds(kind);
  const valid =
    isAbsPath(output.trim()) &&
    output.trim() !== input &&
    (!needs.key || isAbsPath(key.trim())) &&
    (needs.password !== 'output' || password.length > 0) &&
    (kind !== 'jksToPkcs12' || password.length > 0);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await runConfirmed((confirmed) =>
        certsApi.convert(
          ctx.sessionId,
          { kind, input, output: output.trim(), key: needs.key ? key.trim() : null },
          password || null,
          keyPassword || null,
          ctx.sudo,
          confirmed,
        ),
      );
      if (done !== null) {
        toast.success(t('certs.convert.done', { path: output.trim() }));
        onClose();
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      width={520}
      title={t('certs.convert.title')}
      description={input}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('certs.convert.run'),
            onClick: () => void submit(),
            disabled: !valid,
            busy,
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t('certs.convert.kind')}>
          {(id) => (
            <Choice
              id={id}
              value={kind}
              onChange={(k) => {
                setKind(k);
                setOutput(suggestOutput(input, k));
              }}
              options={kinds.map((k) => ({ value: k, label: t(CONVERT_LABEL[k]) }))}
            />
          )}
        </Field>
        <Field label={t('certs.convert.output')} hint={t('certs.convert.outputHint')}>
          {(id) => (
            <TextInput
              id={id}
              className="font-mono"
              value={output}
              onChange={(e) => setOutput(e.target.value)}
            />
          )}
        </Field>
        {needs.key && (
          <Field label={t('certs.convert.key')}>
            {(id) => (
              <TextInput
                id={id}
                className="font-mono"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            )}
          </Field>
        )}
        {needs.password !== 'none' && (
          <Field
            label={
              needs.password === 'output'
                ? t('certs.convert.outPassword')
                : t('certs.convert.srcPassword')
            }
            hint={kind === 'jksToPkcs12' ? t('certs.convert.samePassword') : undefined}
          >
            {(id) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="off"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
        )}
        {needs.keyPassword && (
          <Field label={t('certs.convert.keyPassword')} hint={t('certs.convert.keyPasswordHint')}>
            {(id) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="off"
                value={keyPassword}
                onChange={(e) => setKeyPassword(e.target.value)}
              />
            )}
          </Field>
        )}
        {error && (
          <ErrorState variant="inline" title={t('ui3.security.certs.opFailed')} message={error} />
        )}
      </div>
    </Dialog>
  );
}

/** Saves public certificates to this computer: the file's bundle as PEM, or one as DER. */
async function exportCerts(certs: readonly CertInfo[], der: boolean, name: string) {
  const path = await saveFile({
    title: t('certs.export.title'),
    defaultPath: `${name}.${der ? 'der' : 'pem'}`,
    filters: [
      der
        ? { name: 'DER', extensions: ['der', 'cer'] }
        : { name: 'PEM', extensions: ['pem', 'crt'] },
    ],
  });
  if (!path) return;
  try {
    await certsApi.exportLocal(certs.map((c) => c.pem).join(''), der, path);
    toast.success(t('certs.export.done', { path }));
  } catch (e) {
    toast.error(describeError(e));
  }
}

function baseName(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name) || 'certificate';
}

/** Checks and file operations of a certificate file. */
export function CertTools({
  ctx,
  file,
  cert,
  certs,
  onVerified,
}: {
  ctx: CertsCtx;
  file: CertFile;
  cert: CertInfo | null;
  certs: readonly CertInfo[];
  onVerified?: (r: VerifyReport) => void;
}) {
  const [converting, setConverting] = useState(false);
  const kinds = conversionsFor(file.kind);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2 border-t border-border pt-3">
        <Button
          size="sm"
          icon={<Download size={16} />}
          disabled={certs.length === 0}
          onClick={() => void exportCerts(certs, false, baseName(file.path))}
        >
          {t('certs.export.pem')}
        </Button>
        <Button
          size="sm"
          icon={<Download size={16} />}
          disabled={!cert}
          onClick={() => cert && void exportCerts([cert], true, baseName(file.path))}
        >
          {t('certs.export.der')}
        </Button>
        {kinds.length > 0 && (
          <Button size="sm" icon={<Repeat size={16} />} onClick={() => setConverting(true)}>
            {t('certs.convert.open')}
          </Button>
        )}
      </div>
      <VerifyTool key={`v-${file.path}`} ctx={ctx} path={file.path} onVerified={onVerified} />
      {cert && <HostnameTool key={`h-${cert.sha256}`} cert={cert} />}
      <KeyMatchTool key={`k-${file.path}`} ctx={ctx} path={file.path} />
      {converting && kinds.length > 0 && (
        <ConvertDialog
          ctx={ctx}
          input={file.path}
          kinds={kinds}
          onClose={() => setConverting(false)}
        />
      )}
    </div>
  );
}
