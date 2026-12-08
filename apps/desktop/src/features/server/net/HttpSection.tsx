import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ClipboardPaste,
  Copy,
  FilePlus2,
  History,
  Library,
  Save,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type {
  HttpHistoryEntry,
  HttpMethod,
  HttpSpec,
  SavedRequest,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Checkbox } from '../../../shared/ui/checkbox';
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Textarea } from '../../../shared/ui/textarea';
import { toast } from '../../../stores/toasts';
import { useLayout } from '../../../stores/layout';
import { specLabel } from '../../workspace/titles';
import { useCapabilities } from '../capabilities';
import type { SectionViewProps } from '../sections';
import { netApi } from './api';
import { HttpRequestEditor } from './HttpRequestEditor';
import { HttpResponseView } from './HttpResponseView';
import { TONE_TEXT, emptySpec, statusTone } from './model';
import { SourcePicker, errorText } from './parts';
import { EMPTY_DRAFT, useNetUi } from './store';
import { useLoader } from './useLoader';
// ── s7a: links ──
import { useIntent } from '../links/links';
// ── end s7a ──

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

type SideTab = 'saved' | 'history';

/**
 * HTTP / API client (ТЗ §11), a simple Postman: any method, JSON/XML/SOAP/
 * form bodies, headers, Bearer/Basic auth, client certificates, timeout,
 * proxy; sent from this computer (every stage timed, TLS described) or from
 * the connected server (its curl). Saved requests keep their secrets in the
 * secret store; the history and cURL exports leave them out by default.
 */
export default function HttpSection({ sessionId, tabId, compact }: SectionViewProps) {
  const draft = useNetUi((s) => s.http[tabId] ?? EMPTY_DRAFT);
  const patch = useNetUi((s) => s.patchHttp);
  const caps = useCapabilities((s) => {
    const e = s.bySession[sessionId];
    return e && 'caps' in e ? e.caps : undefined;
  });
  const serverName = useLayout((s) => {
    const pane = Object.values(s.layout.panes).find((p) => p.sessionId === sessionId);
    return pane?.spec ? specLabel(pane.spec) : '';
  });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ── s7a: links ── a URL to request (the user sends it)
  useIntent(tabId, 'http', (i) => {
    if (!i.url) return;
    const cur = useNetUi.getState().http[tabId] ?? EMPTY_DRAFT;
    patch(tabId, { spec: { ...cur.spec, url: i.url }, response: null, respondedAt: null });
  });
  // ── end s7a ──
  const [side, setSide] = useState<SideTab>('saved');
  const [dialog, setDialog] = useState<'import' | 'export' | 'save' | null>(null);
  const [showSide, setShowSide] = useState(!compact);
  const savedLoader = useLoader<SavedRequest[]>(netApi.saved);
  const historyLoader = useLoader<HttpHistoryEntry[]>(netApi.history);
  const saved = useMemo(() => savedLoader.data ?? [], [savedLoader.data]);
  const history = historyLoader.data ?? [];
  const listError = savedLoader.error ?? historyLoader.error;

  const spec = draft.spec;
  const setSpec = (next: HttpSpec) => patch(tabId, { spec: next });
  const savedEntry = draft.savedId ? saved.find((r) => r.id === draft.savedId) : undefined;
  const serverBlocked =
    draft.source === 'server' && caps && (!caps.posix || !caps.tools.includes('curl'));

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    setSending(true);
    setError(null);
    try {
      const response = await netApi.send({
        source: draft.source,
        sessionId: draft.source === 'server' ? sessionId : null,
        spec,
        savedId: draft.savedId,
        recordHistory: true,
      });
      patch(tabId, { response, respondedAt: Date.now() });
      historyLoader.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const open = (s: HttpSpec, savedId: string | null, savedName = '') =>
    patch(tabId, { spec: s, savedId, savedName, response: null, respondedAt: null });

  const collections = useMemo(() => {
    const m = new Map<string, SavedRequest[]>();
    for (const r of saved) {
      const k = r.collection || '';
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [saved]);

  return (
    <div className={cn('flex h-full min-h-0', compact ? 'flex-col' : 'flex-row')}>
      {showSide && (
        <aside
          className={cn(
            'flex min-h-0 shrink-0 flex-col gap-2 border-border p-2',
            compact ? 'max-h-64 border-b' : 'w-64 border-r',
          )}
        >
          <SegmentedTabs<SideTab>
            compact
            stretch
            aria-label={t('http.sidebar')}
            value={side}
            onChange={setSide}
            items={[
              { value: 'saved', label: t('http.saved'), icon: Library, count: saved.length },
              { value: 'history', label: t('http.history'), icon: History, count: history.length },
            ]}
          />
          <div className="min-h-0 flex-1 overflow-auto">
            {listError ? (
              <p role="alert" className="p-2 text-caption text-destructive">
                {errorText(listError)}
              </p>
            ) : null}
            {side === 'saved' &&
              (saved.length === 0 ? (
                <p className="p-2 text-caption text-muted-foreground">{t('http.savedEmpty')}</p>
              ) : (
                collections.map(([name, items]) => (
                  <div key={name || '-'} className="mb-2">
                    <p className="px-2 py-1 text-caption font-medium text-muted-foreground">
                      {name || t('http.noCollection')}
                    </p>
                    {items.map((r) => (
                      <div
                        key={r.id}
                        className={cn(
                          'group flex items-center gap-1 rounded-sm px-2 hover:bg-muted/60',
                          draft.savedId === r.id && 'bg-primary/10',
                        )}
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-body"
                          onClick={() => open(r.spec, r.id, r.name)}
                          title={r.spec.url}
                        >
                          <span className="w-14 shrink-0 font-mono text-mono text-muted-foreground">
                            {r.spec.method}
                          </span>
                          <span className="truncate">{r.name}</span>
                        </button>
                        <IconButton
                          label={t('http.deleteSaved')}
                          icon={<Trash2 size={14} />}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          onClick={() =>
                            void netApi.savedDelete(r.id).then(
                              () => {
                                if (draft.savedId === r.id) patch(tabId, { savedId: null });
                                savedLoader.reload();
                              },
                              (e: unknown) => toast.error(errorText(e)),
                            )
                          }
                        />
                      </div>
                    ))}
                  </div>
                ))
              ))}
            {side === 'history' && (
              <>
                {history.length === 0 ? (
                  <p className="p-2 text-caption text-muted-foreground">{t('http.historyEmpty')}</p>
                ) : (
                  <>
                    <p className="px-2 pb-1 text-caption text-muted-foreground">
                      {t('http.historyNoSecrets')}
                    </p>
                    {history.map((h) => (
                      <div
                        key={h.id}
                        className="group flex items-center gap-1 rounded-sm px-2 hover:bg-muted/60"
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 flex-col py-1 text-left"
                          onClick={() => open(h.spec, null)}
                          title={h.spec.url}
                        >
                          <span className="flex w-full items-center gap-2 text-body">
                            <span className="w-14 shrink-0 font-mono text-mono text-muted-foreground">
                              {h.spec.method}
                            </span>
                            <span className="truncate">{h.spec.url}</span>
                          </span>
                          <span className="text-caption text-muted-foreground">
                            <span className={TONE_TEXT[statusTone(h.status)]}>
                              {h.status ?? h.failure ?? '—'}
                            </span>
                            {' · '}
                            {h.source === 'local'
                              ? t('net.source.local')
                              : (h.server ?? t('net.source.server'))}
                            {' · '}
                            {new Date(h.at).toLocaleString([], {
                              dateStyle: 'short',
                              timeStyle: 'short',
                            })}
                          </span>
                        </button>
                        <IconButton
                          label={t('http.deleteHistory')}
                          icon={<X size={14} />}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          onClick={() =>
                            void netApi.historyDelete(h.id).then(
                              () => historyLoader.reload(),
                              (e: unknown) => toast.error(errorText(e)),
                            )
                          }
                        />
                      </div>
                    ))}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash2 size={14} />}
                      onClick={() =>
                        void netApi.historyDelete(null).then(
                          () => historyLoader.reload(),
                          (e: unknown) => toast.error(errorText(e)),
                        )
                      }
                    >
                      {t('http.historyClear')}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
        </aside>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-3">
        <div className="flex flex-wrap items-center gap-2">
          <IconButton
            label={showSide ? t('http.hideSidebar') : t('http.showSidebar')}
            icon={<Library size={16} />}
            aria-pressed={showSide}
            onClick={() => setShowSide((v) => !v)}
          />
          <span className="min-w-0 flex-1 truncate text-heading">
            {draft.savedId ? draft.savedName : t('http.newRequest')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            icon={<FilePlus2 size={16} />}
            onClick={() => open(emptySpec(), null)}
          >
            {t('http.new')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<ClipboardPaste size={16} />}
            onClick={() => setDialog('import')}
          >
            {t('http.import')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<Copy size={16} />}
            disabled={!spec.url.trim()}
            onClick={() => setDialog('export')}
          >
            {t('http.export')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<Save size={16} />}
            disabled={!spec.url.trim()}
            onClick={() => setDialog('save')}
          >
            {t('http.save')}
          </Button>
        </div>

        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => void send(e)}>
          <Choice<HttpMethod>
            label={t('http.method')}
            size="md"
            className="w-28 font-mono"
            value={spec.method}
            onChange={(method) => setSpec({ ...spec, method })}
            options={METHODS.map((m) => ({ value: m, label: m }))}
          />
          <Input
            size="md"
            className="min-w-64 flex-1 font-mono"
            value={spec.url}
            placeholder="https://api.example.com/v1/items"
            aria-label={t('http.url')}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(e) => setSpec({ ...spec, url: e.target.value })}
          />
          <SourcePicker
            value={draft.source}
            serverName={serverName}
            onChange={(source) => patch(tabId, { source })}
          />
          <Button
            type="submit"
            variant="primary"
            icon={<Send size={16} />}
            busy={sending}
            disabled={sending || !spec.url.trim() || !!serverBlocked}
          >
            {t('http.send')}
          </Button>
        </form>
        {serverBlocked && (
          <p className="text-caption text-warning">
            {caps && !caps.posix ? t('reason.notPosix') : t('net.toolMissing', { tool: 'curl' })}
          </p>
        )}
        {draft.source === 'server' && !serverBlocked && (
          <p className="text-caption text-muted-foreground">{t('http.serverHint')}</p>
        )}

        <HttpRequestEditor
          spec={spec}
          onChange={setSpec}
          source={draft.source}
          hasStoredSecrets={!!savedEntry?.hasSecrets}
        />

        {error && (
          <p role="alert" className="text-body text-destructive">
            {error}
          </p>
        )}
        {draft.response ? (
          <div className="border-t border-border pt-3">
            <HttpResponseView response={draft.response} />
          </div>
        ) : (
          !error &&
          !sending && <p className="text-body text-muted-foreground">{t('http.noResponseYet')}</p>
        )}
      </div>

      <ImportDialog
        open={dialog === 'import'}
        onClose={() => setDialog(null)}
        onImported={(s) => open(s, null)}
      />
      <ExportDialog
        open={dialog === 'export'}
        onClose={() => setDialog(null)}
        spec={spec}
        savedId={draft.savedId}
      />
      <SaveDialog
        open={dialog === 'save'}
        onClose={() => setDialog(null)}
        spec={spec}
        existing={savedEntry ?? null}
        collections={collections.map(([n]) => n).filter(Boolean)}
        onSaved={(r) => {
          patch(tabId, { savedId: r.id, savedName: r.name });
          savedLoader.reload();
        }}
      />
    </div>
  );
}

function ImportDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (spec: HttpSpec) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await netApi.importCurl(text);
      onImported(r.spec);
      if (r.warnings.length) toast.info(t('http.importWarnings', { list: r.warnings.join('; ') }));
      setText('');
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('http.importTitle')}
      description={t('http.importHint')}
      width={640}
      footer={
        <DialogActions
          primary={{
            label: t('http.importDo'),
            onClick: () => void submit(),
            busy,
            disabled: !text.trim(),
          }}
          cancel={onClose}
        />
      }
    >
      <Textarea
        className="min-h-48 font-mono text-mono"
        value={text}
        aria-label={t('http.importTitle')}
        placeholder="curl -X POST https://api.example.com -H 'Content-Type: application/json' -d '{}'"
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
      />
      {error && <p className="mt-2 text-caption text-destructive">{error}</p>}
    </Dialog>
  );
}

function ExportDialog({
  open,
  onClose,
  spec,
  savedId,
}: {
  open: boolean;
  onClose: () => void;
  spec: HttpSpec;
  savedId: string | null;
}) {
  return (
    <Dialog open={open} onClose={onClose} title={t('http.exportTitle')} width={640}>
      {/* Mounted per opening: secrets are never included by default. */}
      <ExportBody onClose={onClose} spec={spec} savedId={savedId} />
    </Dialog>
  );
}

function ExportBody({
  onClose,
  spec,
  savedId,
}: {
  onClose: () => void;
  spec: HttpSpec;
  savedId: string | null;
}) {
  const [withSecrets, setWithSecrets] = useState(false);
  const [result, setResult] = useState<{ text: string; error: string | null }>({
    text: '',
    error: null,
  });
  useEffect(() => {
    let live = true;
    netApi.exportCurl(spec, withSecrets, savedId).then(
      (text) => live && setResult({ text, error: null }),
      (e: unknown) => live && setResult({ text: '', error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [spec, withSecrets, savedId]);
  const text = result.text;
  return (
    <>
      <label className="mb-2 flex items-center gap-2 text-body">
        <Checkbox checked={withSecrets} onCheckedChange={(v) => setWithSecrets(v === true)} />
        {t('http.exportSecrets')}
      </label>
      {withSecrets && (
        <p className="mb-2 text-caption text-warning">{t('http.exportSecretsWarning')}</p>
      )}
      <pre className="max-h-80 overflow-auto rounded-md border border-border px-3 py-2 font-mono text-mono whitespace-pre-wrap break-all select-text">
        {text}
      </pre>
      {result.error && <p className="mt-2 text-caption text-destructive">{result.error}</p>}
      <div className="mt-4 flex justify-end">
        <DialogActions
          primary={{
            label: t('http.copy'),
            disabled: !text,
            onClick: () =>
              void navigator.clipboard.writeText(text).then(
                () => {
                  toast.success(t('net.copied'));
                  onClose();
                },
                () => toast.error(t('net.copyFailed')),
              ),
          }}
          cancel={onClose}
        />
      </div>
    </>
  );
}

function SaveDialog({
  open,
  onClose,
  spec,
  existing,
  collections,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  spec: HttpSpec;
  existing: SavedRequest | null;
  collections: string[];
  onSaved: (r: SavedRequest) => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={existing ? t('http.saveTitleEdit') : t('http.saveTitle')}
    >
      {/* Mounted per opening: the fields start from the saved request. */}
      <SaveForm
        onClose={onClose}
        spec={spec}
        existing={existing}
        collections={collections}
        onSaved={onSaved}
      />
    </Dialog>
  );
}

function SaveForm({
  onClose,
  spec,
  existing,
  collections,
  onSaved,
}: {
  onClose: () => void;
  spec: HttpSpec;
  existing: SavedRequest | null;
  collections: string[];
  onSaved: (r: SavedRequest) => void;
}) {
  const [name, setName] = useState(existing?.name ?? '');
  const [collection, setCollection] = useState(existing?.collection ?? '');
  const [keepSecrets, setKeepSecrets] = useState(existing ? existing.hasSecrets : true);
  const [asNew, setAsNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await netApi.save({
        id: existing && !asNew ? existing.id : null,
        name,
        collection,
        spec,
        keepSecrets,
      });
      toast.success(t('http.savedOk'));
      onSaved(r);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form id="http-save" className="flex flex-col gap-3" onSubmit={(e) => void submit(e)}>
      <Field label={t('http.saveName')}>
        {(id) => (
          <TextInput
            id={id}
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label={t('http.saveCollection')} hint={t('http.saveCollectionHint')}>
        {(id) => (
          <TextInput
            id={id}
            value={collection}
            maxLength={200}
            list="http-collections"
            onChange={(e) => setCollection(e.target.value)}
          />
        )}
      </Field>
      <datalist id="http-collections">
        {collections.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <label className="flex items-start gap-2 text-body">
        <Checkbox checked={keepSecrets} onCheckedChange={(v) => setKeepSecrets(v === true)} />
        <span>
          {t('http.keepSecrets')}
          <span className="block text-caption text-muted-foreground">
            {t('http.keepSecretsHint')}
          </span>
        </span>
      </label>
      {existing && (
        <label className="flex items-center gap-2 text-body">
          <Checkbox checked={asNew} onCheckedChange={(v) => setAsNew(v === true)} />
          {t('http.saveAsNew')}
        </label>
      )}
      {error && <p className="text-caption text-destructive">{error}</p>}
      <div className="mt-2 flex justify-end">
        <DialogActions
          primary={{ label: t('http.save'), submit: true, busy, disabled: !name.trim() }}
          cancel={onClose}
        />
      </div>
    </form>
  );
}
