import { useMemo, useState } from 'react';
import { FolderOpen, Lock, LockOpen, Plus, X } from 'lucide-react';
import type {
  AuthKind,
  BodyKind,
  FormField,
  HttpHeader,
  HttpSpec,
  NetSource,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Field, TextInput } from '../../../components/Field';
import { openFile } from '../../../ipc/dialog';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Checkbox } from '../../../shared/ui/checkbox';
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Textarea } from '../../../shared/ui/textarea';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { isSecretName, readQuery, writeQuery, type QueryParam } from './model';

type EditorTab = 'headers' | 'query' | 'body' | 'auth' | 'settings';

/** Shown in an empty secret field of a saved request whose secret is stored. */
function storedHint(saved: boolean) {
  return saved ? t('http.storedSecret') : undefined;
}

/**
 * The request's parts (ТЗ §11): headers (secret ones masked in the history
 * and exports), body (JSON, XML/SOAP, text, form, multipart), Bearer/Basic
 * auth, timeout, redirects, TLS verification, client certificate, proxy.
 */
export function HttpRequestEditor({
  spec,
  onChange,
  source,
  hasStoredSecrets,
}: {
  spec: HttpSpec;
  onChange: (spec: HttpSpec) => void;
  source: NetSource;
  hasStoredSecrets: boolean;
}) {
  const [tab, setTab] = useState<EditorTab>('headers');
  const set = (p: Partial<HttpSpec>) => onChange({ ...spec, ...p });
  const activeHeaders = spec.headers.filter((h) => h.enabled).length;
  const queryCount = useMemo(() => readQuery(spec.url).length, [spec.url]);
  return (
    // Fills the request card: the part switch stays, the part scrolls under it.
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <SegmentedTabs<EditorTab>
        compact
        className="shrink-0 self-start"
        aria-label={t('http.parts')}
        value={tab}
        onChange={setTab}
        items={[
          { value: 'headers', label: t('http.tab.headers'), count: activeHeaders },
          { value: 'query', label: t('ui3.net.http.tab.query'), count: queryCount },
          { value: 'body', label: t('http.tab.body') },
          { value: 'auth', label: t('http.tab.auth') },
          { value: 'settings', label: t('ui3.net.http.tab.settings') },
        ]}
      />
      {/* -m-1 p-1: focus rings of the fields at the edges are not clipped. */}
      <div className="-m-1 flex min-h-0 flex-1 flex-col overflow-y-auto p-1">
        {tab === 'query' && <QueryEditor url={spec.url} onChange={(url) => set({ url })} />}
        {tab === 'headers' && (
          <HeadersEditor
            headers={spec.headers}
            onChange={(headers) => set({ headers })}
            stored={hasStoredSecrets}
          />
        )}
        {tab === 'body' && (
          <BodyEditor spec={spec} onChange={set} source={source} stored={hasStoredSecrets} />
        )}
        {tab === 'auth' && <AuthEditor spec={spec} onChange={set} stored={hasStoredSecrets} />}
        {tab === 'settings' && (
          <SettingsEditor spec={spec} onChange={set} source={source} stored={hasStoredSecrets} />
        )}
      </div>
    </div>
  );
}

/**
 * Column captions over key/value rows, on the same grid as the rows: an optional
 * checkbox column, the name (`nameClass` — the same width as the name field), the
 * value, and room for `trailing` row icons (--h-control each).
 */
function KvHead({
  name,
  value,
  nameClass,
  check = false,
  trailing,
}: {
  name: string;
  value: string;
  nameClass: string;
  check?: boolean;
  trailing: number;
}) {
  return (
    <div
      aria-hidden
      className="flex shrink-0 items-center gap-1.5 text-caption text-muted-foreground"
    >
      {check && <span className="size-4 shrink-0" />}
      <span className={cn('shrink-0 truncate px-3', nameClass)}>{name}</span>
      <span className="min-w-0 flex-1 truncate px-3">{value}</span>
      {Array.from({ length: trailing }, (_, i) => (
        <span key={i} className="w-(--h-control) shrink-0" />
      ))}
    </div>
  );
}

/**
 * The URL's query parameters as rows (ТЗ §28). The URL stays the one source of
 * truth: edits rewrite it; a URL typed above refills the rows.
 */
function QueryEditor({ url, onChange }: { url: string; onChange: (url: string) => void }) {
  const [rows, setRows] = useState<QueryParam[]>(() => readQuery(url));
  const [seen, setSeen] = useState(url);
  if (url !== seen) {
    setSeen(url);
    if (writeQuery(url, rows) !== url) setRows(readQuery(url));
  }
  const update = (next: QueryParam[]) => {
    setRows(next);
    const u = writeQuery(url, next);
    setSeen(u);
    if (u !== url) onChange(u);
  };
  const put = (i: number, p: Partial<QueryParam>) =>
    update(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <div className="flex flex-col gap-1.5">
      {rows.length === 0 ? (
        <p className="text-caption text-muted-foreground">{t('ui3.net.http.queryEmpty')}</p>
      ) : (
        <KvHead
          name={t('ui3.net.http.paramName')}
          value={t('http.fieldValue')}
          nameClass="w-48"
          trailing={1}
        />
      )}
      {rows.map((r, i) => (
        <div key={i} className="flex shrink-0 items-center gap-1.5">
          <Input
            size="md"
            className="w-48 shrink-0 font-mono"
            value={r.name}
            placeholder={t('ui3.net.http.paramName')}
            aria-label={t('ui3.net.http.paramName')}
            spellCheck={false}
            onChange={(e) => put(i, { name: e.target.value })}
          />
          <Input
            size="md"
            className="min-w-0 flex-1 font-mono"
            value={r.value}
            placeholder={t('http.fieldValue')}
            aria-label={t('http.fieldValue')}
            spellCheck={false}
            onChange={(e) => put(i, { value: e.target.value })}
          />
          <IconButton
            label={t('http.remove')}
            icon={<X className="size-(--icon)" />}
            onClick={() => update(rows.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      <div>
        <Button
          variant="ghost"
          icon={<Plus className="size-(--icon)" />}
          onClick={() => setRows([...rows, { name: '', value: '' }])}
          className="self-start"
        >
          {t('ui3.net.http.addParam')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">{t('ui3.net.http.queryHint')}</p>
    </div>
  );
}

function HeadersEditor({
  headers,
  onChange,
  stored,
}: {
  headers: HttpHeader[];
  onChange: (h: HttpHeader[]) => void;
  stored: boolean;
}) {
  const put = (i: number, p: Partial<HttpHeader>) =>
    onChange(headers.map((h, j) => (j === i ? { ...h, ...p } : h)));
  return (
    <div className="flex flex-col gap-1.5">
      {headers.length > 0 && (
        <KvHead
          check
          name={t('http.headerName')}
          value={t('http.headerValue')}
          nameClass="w-48"
          trailing={2}
        />
      )}
      {headers.map((h, i) => (
        <div key={i} className="flex shrink-0 items-center gap-1.5">
          <Checkbox
            checked={h.enabled}
            aria-label={t('http.enabled')}
            onCheckedChange={(v) => put(i, { enabled: v === true })}
          />
          <Input
            size="md"
            className="w-48 shrink-0 font-mono"
            value={h.name}
            placeholder={t('http.headerName')}
            aria-label={t('http.headerName')}
            spellCheck={false}
            onChange={(e) => put(i, { name: e.target.value })}
          />
          <Input
            size="md"
            className="min-w-0 flex-1 font-mono"
            type={h.secret ? 'password' : 'text'}
            value={h.value}
            placeholder={h.secret ? storedHint(stored) : t('http.headerValue')}
            aria-label={t('http.headerValue')}
            spellCheck={false}
            onChange={(e) => put(i, { value: e.target.value })}
          />
          <IconButton
            label={h.secret ? t('http.secretOn') : t('http.secretOff')}
            icon={
              h.secret ? <Lock className="size-(--icon)" /> : <LockOpen className="size-(--icon)" />
            }
            aria-pressed={h.secret}
            onClick={() => put(i, { secret: !h.secret })}
          />
          <IconButton
            label={t('http.remove')}
            icon={<X className="size-(--icon)" />}
            onClick={() => onChange(headers.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      <div>
        <Button
          variant="ghost"
          icon={<Plus className="size-(--icon)" />}
          onClick={() =>
            onChange([...headers, { name: '', value: '', enabled: true, secret: false }])
          }
        >
          {t('http.addHeader')}
        </Button>
      </div>
    </div>
  );
}

const bodyKinds = (): { value: BodyKind; label: string }[] => [
  { value: 'none', label: t('http.body.none') },
  { value: 'json', label: 'JSON' },
  { value: 'xml', label: 'XML / SOAP' },
  { value: 'text', label: t('http.body.text') },
  { value: 'form', label: 'x-www-form-urlencoded' },
  { value: 'multipart', label: 'multipart/form-data' },
];

function BodyEditor({
  spec,
  onChange,
  source,
  stored,
}: {
  spec: HttpSpec;
  onChange: (p: Partial<HttpSpec>) => void;
  source: NetSource;
  stored: boolean;
}) {
  const body = spec.body;
  const setBody = (p: Partial<HttpSpec['body']>) => onChange({ body: { ...body, ...p } });
  const fields = body.fields;
  const put = (i: number, p: Partial<FormField>) =>
    setBody({ fields: fields.map((f, j) => (j === i ? { ...f, ...p } : f)) });
  const jsonError =
    body.kind === 'json' && body.text.trim()
      ? (() => {
          try {
            JSON.parse(body.text);
            return null;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        })()
      : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex shrink-0 flex-wrap items-end gap-2">
        <Field label={t('http.body.kind')}>
          {() => (
            <Choice<BodyKind>
              label={t('http.body.kind')}
              size="md"
              className="w-56"
              value={body.kind}
              onChange={(kind) => setBody({ kind })}
              options={bodyKinds()}
            />
          )}
        </Field>
        {body.kind !== 'none' && body.kind !== 'multipart' && (
          <Field label={t('http.body.contentType')} className="w-64">
            {(id) => (
              <TextInput
                id={id}
                value={body.contentType ?? ''}
                placeholder={
                  body.kind === 'xml'
                    ? 'application/xml · application/soap+xml'
                    : t('http.body.contentTypeAuto')
                }
                spellCheck={false}
                onChange={(e) =>
                  setBody({ contentType: e.target.value.trim() ? e.target.value : null })
                }
              />
            )}
          </Field>
        )}
        {body.kind === 'json' && body.text.trim() && !jsonError && (
          <Button
            variant="ghost"
            onClick={() => setBody({ text: JSON.stringify(JSON.parse(body.text), null, 2) })}
          >
            {t('http.body.format')}
          </Button>
        )}
      </div>
      {(body.kind === 'json' || body.kind === 'xml' || body.kind === 'text') && (
        <>
          <Textarea
            className="min-h-40 flex-1 font-mono text-mono"
            value={body.text}
            spellCheck={false}
            aria-label={t('http.tab.body')}
            onChange={(e) => setBody({ text: e.target.value })}
          />
          {(body.kind === 'json' || body.kind === 'xml') && (
            <p className="text-caption text-muted-foreground">
              {t('ui3.net.http.bodySecretsHint')}
            </p>
          )}
          {jsonError && (
            <p className="text-caption text-warning">
              {t('http.body.jsonInvalid', { error: jsonError })}
            </p>
          )}
        </>
      )}
      {(body.kind === 'form' || body.kind === 'multipart') && (
        <div className="flex flex-col gap-1.5">
          {fields.length > 0 && (
            <KvHead
              check
              name={t('http.fieldName')}
              value={t('http.fieldValue')}
              nameClass="w-44"
              trailing={body.kind === 'multipart' ? 0 : 1}
            />
          )}
          {fields.map((f, i) => (
            <div key={i} className="flex shrink-0 items-center gap-1.5">
              <Checkbox
                checked={f.enabled}
                aria-label={t('http.enabled')}
                onCheckedChange={(v) => put(i, { enabled: v === true })}
              />
              <Input
                size="md"
                className="w-44 shrink-0 font-mono"
                value={f.name}
                placeholder={t('http.fieldName')}
                aria-label={t('http.fieldName')}
                onChange={(e) => put(i, { name: e.target.value })}
              />
              <Input
                size="md"
                className="min-w-0 flex-1 font-mono"
                // A credential-like field is masked like a password and kept out of
                // the history (the core strips it).
                type={!f.file && isSecretName(f.name) ? 'password' : 'text'}
                autoComplete="off"
                value={f.value}
                placeholder={
                  f.file
                    ? t('http.filePath')
                    : isSecretName(f.name)
                      ? (storedHint(stored) ?? t('http.fieldValue'))
                      : t('http.fieldValue')
                }
                aria-label={f.file ? t('http.filePath') : t('http.fieldValue')}
                onChange={(e) => put(i, { value: e.target.value })}
              />
              {body.kind === 'multipart' && (
                <>
                  <label className="flex items-center gap-1 text-caption text-muted-foreground">
                    <Checkbox
                      checked={f.file}
                      onCheckedChange={(v) => put(i, { file: v === true })}
                    />
                    {t('http.isFile')}
                  </label>
                  {f.file && source === 'local' && (
                    <IconButton
                      label={t('http.pickFile')}
                      icon={<FolderOpen className="size-(--icon)" />}
                      onClick={() =>
                        void openFile({ title: t('http.pickFile') }).then(
                          (p) => p && put(i, { value: p }),
                        )
                      }
                    />
                  )}
                </>
              )}
              <IconButton
                label={t('http.remove')}
                icon={<X className="size-(--icon)" />}
                onClick={() => setBody({ fields: fields.filter((_, j) => j !== i) })}
              />
            </div>
          ))}
          <div>
            <Button
              variant="ghost"
              icon={<Plus className="size-(--icon)" />}
              onClick={() =>
                setBody({
                  fields: [...fields, { name: '', value: '', file: false, enabled: true }],
                })
              }
            >
              {t('http.addField')}
            </Button>
          </div>
          {body.kind === 'multipart' && (
            <p className="text-caption text-muted-foreground">
              {source === 'local' ? t('http.fileLocalHint') : t('http.fileServerHint')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function AuthEditor({
  spec,
  onChange,
  stored,
}: {
  spec: HttpSpec;
  onChange: (p: Partial<HttpSpec>) => void;
  stored: boolean;
}) {
  const a = spec.auth;
  const setAuth = (p: Partial<HttpSpec['auth']>) => onChange({ auth: { ...a, ...p } });
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label={t('http.auth.kind')}>
        {() => (
          <Choice<AuthKind>
            label={t('http.auth.kind')}
            size="md"
            className="w-44"
            value={a.kind}
            onChange={(kind) => setAuth({ kind })}
            options={[
              { value: 'none', label: t('http.auth.none') },
              { value: 'bearer', label: 'Bearer Token' },
              { value: 'basic', label: 'Basic Auth' },
            ]}
          />
        )}
      </Field>
      {a.kind === 'bearer' && (
        <Field label={t('http.auth.token')} className="min-w-64 flex-1" hint={t('http.secretHint')}>
          {(id) => (
            <TextInput
              id={id}
              type="password"
              autoComplete="off"
              value={a.token}
              placeholder={storedHint(stored)}
              onChange={(e) => setAuth({ token: e.target.value })}
            />
          )}
        </Field>
      )}
      {a.kind === 'basic' && (
        <>
          <Field label={t('http.auth.user')} className="w-48">
            {(id) => (
              <TextInput
                id={id}
                autoComplete="off"
                value={a.username}
                onChange={(e) => setAuth({ username: e.target.value })}
              />
            )}
          </Field>
          <Field label={t('http.auth.password')} className="w-48" hint={t('http.secretHint')}>
            {(id) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="off"
                value={a.password}
                placeholder={storedHint(stored)}
                onChange={(e) => setAuth({ password: e.target.value })}
              />
            )}
          </Field>
        </>
      )}
    </div>
  );
}

function SettingsEditor({
  spec,
  onChange,
  source,
  stored,
}: {
  spec: HttpSpec;
  onChange: (p: Partial<HttpSpec>) => void;
  source: NetSource;
  stored: boolean;
}) {
  const proxy = spec.proxy;
  const pick = (key: 'clientCert' | 'clientKey') =>
    void openFile({ title: t(key === 'clientCert' ? 'http.cert' : 'http.key') }).then(
      (p) => p && onChange({ [key]: p }),
    );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-4">
        <Field label={t('http.timeout')} className="w-28">
          {(id) => (
            <TextInput
              id={id}
              type="number"
              min={1}
              max={120}
              value={Math.round(spec.timeoutMs / 1000)}
              onChange={(e) =>
                onChange({
                  timeoutMs: Math.min(120, Math.max(1, Number(e.target.value) || 30)) * 1000,
                })
              }
            />
          )}
        </Field>
        <label className="flex items-center gap-2 text-body">
          <ToggleSwitch
            checked={spec.followRedirects}
            onChange={(followRedirects) => onChange({ followRedirects })}
          />
          {t('http.followRedirects')}
        </label>
        <label className="flex items-center gap-2 text-body">
          <ToggleSwitch
            checked={spec.verifyTls}
            onChange={(verifyTls) => onChange({ verifyTls })}
          />
          {t('http.verifyTls')}
        </label>
      </div>
      {!spec.verifyTls && <p className="text-caption text-warning">{t('http.verifyOffWarning')}</p>}

      <p className="text-label">{t('http.clientCert')}</p>
      <div className="flex flex-wrap items-end gap-2">
        {(['clientCert', 'clientKey'] as const).map((key) => (
          <Field
            key={key}
            label={t(key === 'clientCert' ? 'http.cert' : 'http.key')}
            className="min-w-56 flex-1"
          >
            {(id) => (
              <div className="flex items-center gap-1">
                <TextInput
                  id={id}
                  value={spec[key] ?? ''}
                  placeholder={source === 'local' ? t('http.pemLocal') : t('http.pemServer')}
                  spellCheck={false}
                  onChange={(e) =>
                    onChange({ [key]: e.target.value.trim() ? e.target.value : null })
                  }
                />
                {source === 'local' && (
                  <IconButton
                    label={t('http.pickFile')}
                    icon={<FolderOpen className="size-(--icon)" />}
                    onClick={() => pick(key)}
                  />
                )}
              </div>
            )}
          </Field>
        ))}
        {source === 'server' && (
          <Field label={t('http.passphrase')} className="w-48">
            {(id) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="off"
                value={spec.keyPassphrase}
                placeholder={storedHint(stored)}
                onChange={(e) => onChange({ keyPassphrase: e.target.value })}
              />
            )}
          </Field>
        )}
      </div>
      {source === 'local' && (
        <p className="text-caption text-muted-foreground">{t('http.pemLocalHint')}</p>
      )}

      <p className="text-label">{t('http.proxy')}</p>
      <div className="flex flex-wrap items-end gap-2">
        <Field
          label={t('http.proxyUrl')}
          className="min-w-56 flex-1"
          hint={source === 'local' ? t('http.proxyLocalHint') : undefined}
        >
          {(id) => (
            <TextInput
              id={id}
              value={proxy?.url ?? ''}
              placeholder="http://proxy:3128"
              spellCheck={false}
              onChange={(e) =>
                onChange({
                  proxy: e.target.value.trim()
                    ? {
                        url: e.target.value,
                        username: proxy?.username ?? '',
                        password: proxy?.password ?? '',
                      }
                    : null,
                })
              }
            />
          )}
        </Field>
        <Field label={t('http.auth.user')} className={cn('w-40', !proxy && 'opacity-60')}>
          {(id) => (
            <TextInput
              id={id}
              disabled={!proxy}
              autoComplete="off"
              value={proxy?.username ?? ''}
              onChange={(e) => proxy && onChange({ proxy: { ...proxy, username: e.target.value } })}
            />
          )}
        </Field>
        <Field label={t('http.auth.password')} className={cn('w-40', !proxy && 'opacity-60')}>
          {(id) => (
            <TextInput
              id={id}
              type="password"
              disabled={!proxy}
              autoComplete="off"
              value={proxy?.password ?? ''}
              placeholder={proxy ? storedHint(stored) : undefined}
              onChange={(e) => proxy && onChange({ proxy: { ...proxy, password: e.target.value } })}
            />
          )}
        </Field>
      </div>
    </div>
  );
}
