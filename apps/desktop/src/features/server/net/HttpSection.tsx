import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  ClipboardPaste,
  Copy,
  FilePlus2,
  History,
  Library,
  PanelLeft,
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

import { confirmDestructive } from '../../../app/confirm';
import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Checkbox } from '../../../shared/ui/checkbox';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { LoadingState } from '../../../shared/ui/loading-state';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Skeleton } from '../../../shared/ui/skeleton';
import { TextSkeleton } from '../../../shared/ui/skeletons';
import { SplitPane } from '../../../shared/ui/split-pane';
import { Textarea } from '../../../shared/ui/textarea';
import { ToolbarActions, type ToolbarAction } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import type { SectionViewProps } from '../sections';
import { netApi } from './api';
import { HalfSplit } from './HalfSplit';
import { HttpRequestEditor } from './HttpRequestEditor';
import { HttpResponseView } from './HttpResponseView';
import { TONE_TEXT, emptySpec, statusTone } from './model';
import { SourceBadge, SourcePicker, errorText, useServerName } from './parts';
import { EMPTY_DRAFT, useNetUi } from './store';
import { useLoader } from './useLoader';
// ── s7a: links ──
import { useIntent } from '../links/links';
// ── end s7a ──

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

type SideTab = 'saved' | 'history';

const shortWhen = (at: number) =>
  new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

/** Every word of `q` is found in one of `fields` (case ignored). */
function matches(q: string, fields: (string | null | undefined)[]): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fields.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * HTTP / API client (ТЗ §28): collections, saved requests and the history
 * (searchable) on the left; the request — name, method, URL, where it is sent
 * from, Send, cURL import/export, save — with Headers / Query / Body /
 * Authorization / Settings; the response under it (resizable): status, time,
 * size, body (pretty or raw: JSON, XML/SOAP, text), headers, cookies, stages,
 * TLS. Sent from this computer (every stage timed, TLS described) or from the
 * connected server (its curl). TLS is verified unless switched off for the
 * request. Saved requests keep their secrets in the secret store; the history
 * and cURL exports leave them out by default.
 */
export default function HttpSection({ sessionId, tabId, compact }: SectionViewProps) {
  const draft = useNetUi((s) => s.http[tabId] ?? EMPTY_DRAFT);
  const patch = useNetUi((s) => s.patchHttp);
  const caps = useCapabilities((s) => {
    const e = s.bySession[sessionId];
    return e && 'caps' in e ? e.caps : undefined;
  });
  const serverName = useServerName(sessionId);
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
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<'import' | 'export' | 'save' | null>(null);
  const [showSide, setShowSide] = useState(!compact);
  const savedLoader = useLoader<SavedRequest[]>(netApi.saved);
  const historyLoader = useLoader<HttpHistoryEntry[]>(netApi.history);
  const saved = useMemo(() => savedLoader.data ?? [], [savedLoader.data]);
  const history = useMemo(() => historyLoader.data ?? [], [historyLoader.data]);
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
    const source = draft.source;
    try {
      const response = await netApi.send({
        source,
        sessionId: source === 'server' ? sessionId : null,
        spec,
        savedId: draft.savedId,
        recordHistory: true,
      });
      patch(tabId, { response, sentFrom: source, respondedAt: Date.now() });
      historyLoader.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const open = (s: HttpSpec, savedId: string | null, savedName = '') =>
    patch(tabId, {
      spec: s,
      savedId,
      savedName,
      response: null,
      sentFrom: null,
      respondedAt: null,
    });

  const collections = useMemo(() => {
    const m = new Map<string, SavedRequest[]>();
    for (const r of saved) {
      const k = r.collection || '';
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [saved]);
  const shownCollections = useMemo(
    () =>
      collections
        .map(
          ([name, items]) =>
            [
              name,
              items.filter((r) => matches(query, [r.name, r.spec.url, r.spec.method, name])),
            ] as const,
        )
        .filter(([, items]) => items.length > 0),
    [collections, query],
  );
  const shownHistory = useMemo(
    () =>
      history.filter((h) =>
        matches(query, [h.spec.url, h.spec.method, h.server, String(h.status ?? '')]),
      ),
    [history, query],
  );

  const deleteSaved = async (r: SavedRequest) => {
    const ok = await confirmDestructive({
      title: t('ui3.net.http.deleteSavedQ', { name: r.name }),
      message: r.hasSecrets
        ? t('ui3.net.http.deleteSavedSecrets')
        : t('ui3.net.http.deleteSavedMsg'),
      action: t('ui3.net.http.delete'),
    });
    if (!ok) return;
    netApi.savedDelete(r.id).then(
      () => {
        if (draft.savedId === r.id) patch(tabId, { savedId: null });
        savedLoader.reload();
      },
      (e: unknown) => toast.error(errorText(e)),
    );
  };

  const clearHistory = async () => {
    const ok = await confirmDestructive({
      title: t('ui3.net.http.clearHistoryQ'),
      message: t('ui3.net.http.clearHistoryMsg', { n: history.length }),
      action: t('http.historyClear'),
    });
    if (!ok) return;
    netApi.historyDelete(null).then(
      () => historyLoader.reload(),
      (e: unknown) => toast.error(errorText(e)),
    );
  };

  const savedFirstLoad = savedLoader.data === null && !savedLoader.error;
  const historyFirstLoad = historyLoader.data === null && !historyLoader.error;
  const resetQuery = (
    <Button variant="secondary" onClick={() => setQuery('')}>
      {t('ui4.net.resetFilter')}
    </Button>
  );

  const sidebar = (
    <Panel
      aria-label={t('http.sidebar')}
      className={compact ? 'max-h-64 shrink-0' : 'flex-1'}
      toolbar={
        // One control height in the bar (UI v4): search and the switch are --h-control.
        <div className="flex flex-col gap-2 p-2">
          <SearchInput
            value={query}
            onValueChange={setQuery}
            placeholder={t('ui3.net.http.search')}
          />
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
        </div>
      }
      footer={
        side === 'history' && history.length > 0 ? (
          <ControlSizeProvider size="sm">
            <span className="min-w-0 flex-1 truncate" title={t('http.historyNoSecrets')}>
              {t('http.historyNoSecrets')}
            </span>
            <Button
              variant="danger"
              className="shrink-0"
              icon={<Trash2 className="size-(--icon-sm)" />}
              onClick={() => void clearHistory()}
            >
              {t('http.historyClear')}
            </Button>
          </ControlSizeProvider>
        ) : undefined
      }
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {listError ? (
          <ErrorState
            variant="inline"
            message={errorText(listError)}
            onRetry={() => {
              savedLoader.reload();
              historyLoader.reload();
            }}
            retryLabel={t('net.retry')}
          />
        ) : null}
        {side === 'saved' &&
          (savedFirstLoad ? (
            <TwoLineSkeleton />
          ) : saved.length === 0 ? (
            !savedLoader.error && <EmptyState icon={<Library />} title={t('http.savedEmpty')} />
          ) : shownCollections.length === 0 ? (
            <EmptyState title={t('ui3.net.http.noMatch')} action={resetQuery} />
          ) : (
            shownCollections.map(([name, items]) => (
              <div key={name || '-'} role="group" aria-label={name || t('http.noCollection')}>
                <p className="flex h-(--h-xs) items-center gap-2 px-(--pad-x) text-caption font-medium text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{name || t('http.noCollection')}</span>
                  <span className="tabular-nums">{items.length}</span>
                </p>
                {items.map((r) => (
                  <SideRow
                    key={r.id}
                    active={draft.savedId === r.id}
                    method={r.spec.method}
                    title={r.name}
                    subtitle={r.spec.url}
                    onOpen={() => open(r.spec, r.id, r.name)}
                    action={
                      <IconButton
                        label={t('http.deleteSaved')}
                        icon={<Trash2 className="size-(--icon-sm)" />}
                        onClick={() => void deleteSaved(r)}
                      />
                    }
                  />
                ))}
              </div>
            ))
          ))}
        {side === 'history' &&
          (historyFirstLoad ? (
            <TwoLineSkeleton />
          ) : history.length === 0 ? (
            !historyLoader.error && (
              <EmptyState
                icon={<History />}
                title={t('http.historyEmpty')}
                description={t('http.historyNoSecrets')}
              />
            )
          ) : shownHistory.length === 0 ? (
            <EmptyState title={t('ui3.net.http.noMatch')} action={resetQuery} />
          ) : (
            shownHistory.map((h) => (
              <SideRow
                key={h.id}
                method={h.spec.method}
                title={h.spec.url}
                subtitle={
                  <>
                    <span className={TONE_TEXT[statusTone(h.status)]}>
                      {h.status ?? h.failure ?? '—'}
                    </span>
                    {' · '}
                    {h.source === 'local'
                      ? t('net.source.local')
                      : (h.server ?? t('net.source.server'))}
                    {' · '}
                    {shortWhen(h.at)}
                  </>
                }
                onOpen={() => open(h.spec, null)}
                action={
                  <IconButton
                    label={t('http.deleteHistory')}
                    icon={<X className="size-(--icon-sm)" />}
                    onClick={() =>
                      void netApi.historyDelete(h.id).then(
                        () => historyLoader.reload(),
                        (e: unknown) => toast.error(errorText(e)),
                      )
                    }
                  />
                }
              />
            ))
          ))}
      </div>
    </Panel>
  );

  // Request panel header (ADR-0035 §8): «Отправить» is the primary in the URL row;
  // Save is secondary with text; New / Import / Export and the collections toggle are
  // tertiary icons (into «…» when narrow).
  const actions: ToolbarAction[] = [
    {
      id: 'save',
      label: t('http.save'),
      icon: <Save className="size-(--icon)" />,
      variant: 'secondary',
      disabled: !spec.url.trim(),
      onSelect: () => setDialog('save'),
    },
    {
      id: 'new',
      label: t('http.new'),
      icon: <FilePlus2 className="size-(--icon)" />,
      variant: 'ghost',
      iconOnly: true,
      onSelect: () => open(emptySpec(), null),
    },
    {
      id: 'import',
      label: t('http.import'),
      icon: <ClipboardPaste className="size-(--icon)" />,
      variant: 'ghost',
      iconOnly: true,
      onSelect: () => setDialog('import'),
    },
    {
      id: 'export',
      label: t('http.export'),
      icon: <Copy className="size-(--icon)" />,
      variant: 'ghost',
      iconOnly: true,
      disabled: !spec.url.trim(),
      onSelect: () => setDialog('export'),
    },
    {
      id: 'side',
      label: showSide ? t('http.hideSidebar') : t('http.showSidebar'),
      icon: <PanelLeft className="size-(--icon)" />,
      variant: 'ghost',
      iconOnly: true,
      pressed: showSide,
      separatorBefore: true,
      onSelect: () => setShowSide((v) => !v),
    },
  ];

  const response = (
    <Panel
      aria-label={t('http.response')}
      title={t('http.response')}
      className={compact ? 'min-h-80 shrink-0' : 'flex-1'}
      // The body, headers and log scroll inside the view, the header stays.
      padded
      bodyClassName="gap-2"
    >
      {sending ? (
        // The shape of the answer while it comes: a status line and the body.
        <>
          <LoadingState
            variant="inline"
            label={t('ui3.net.http.sending', {
              where:
                draft.source === 'local'
                  ? t('net.source.local')
                  : serverName || t('net.source.server'),
            })}
          />
          <TextSkeleton lines={16} className="rounded-lg ring-1 ring-border" />
        </>
      ) : (
        <>
          {error && (
            <ErrorState variant="inline" title={t('ui3.net.http.sendFailed')} message={error} />
          )}
          {draft.response ? (
            <HttpResponseView
              response={draft.response}
              sentFrom={draft.sentFrom}
              server={serverName}
            />
          ) : (
            !error && (
              <EmptyState
                icon={<Send />}
                title={t('http.noResponseYet')}
                description={t('ui3.net.http.noResponseHint')}
              />
            )
          )}
        </>
      )}
    </Panel>
  );

  const urlBar = (
    <form className="flex flex-col gap-2 px-(--pad-x) py-2" onSubmit={(e) => void send(e)}>
      {/* Method, URL, source and Send: one row, one height (--h-control). */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Choice<HttpMethod>
          label={t('http.method')}
          className="w-28 shrink-0 font-mono"
          value={spec.method}
          onChange={(method) => setSpec({ ...spec, method })}
          options={METHODS.map((m) => ({ value: m, label: m }))}
        />
        <Input
          className="min-w-48 flex-1 basis-64 font-mono"
          value={spec.url}
          title={spec.url || undefined}
          placeholder="https://api.example.com/v1/items"
          aria-label={t('http.url')}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => setSpec({ ...spec, url: e.target.value })}
        />
        <SourcePicker
          className="w-48 shrink-0"
          value={draft.source}
          serverName={serverName}
          onChange={(source) => patch(tabId, { source })}
        />
        <Button
          type="submit"
          variant="primary"
          className="shrink-0"
          icon={<Send className="size-(--icon)" />}
          busy={sending}
          disabled={sending || !spec.url.trim() || !!serverBlocked}
        >
          {t('http.send')}
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
        <span>{t('ui3.net.http.sentFrom')}</span>
        <SourceBadge source={draft.source} server={serverName} />
        {!spec.verifyTls && <span className="text-warning">{t('ui3.net.http.tlsOff')}</span>}
        {serverBlocked ? (
          <span className="text-warning">
            {caps && !caps.posix ? t('reason.notPosix') : t('net.toolMissing', { tool: 'curl' })}
          </span>
        ) : (
          draft.source === 'server' && <span className="min-w-0">{t('http.serverHint')}</span>
        )}
      </div>
    </form>
  );

  const request = (
    <Panel
      aria-label={t('ui3.net.http.toolbar')}
      className={compact ? 'shrink-0' : 'flex-1'}
      title={
        <span title={draft.savedId ? draft.savedName : undefined}>
          {draft.savedId ? draft.savedName : t('http.newRequest')}
        </span>
      }
      description={savedEntry?.collection || undefined}
      actions={<ToolbarActions align="end" actions={actions} />}
      toolbar={urlBar}
      padded
    >
      <HttpRequestEditor
        spec={spec}
        onChange={setSpec}
        source={draft.source}
        hasStoredSecrets={!!savedEntry?.hasSecrets}
      />
    </Panel>
  );

  // Request and response: two equal cards (UI v4, 50/50), still resizable.
  const main = compact ? (
    <>
      {request}
      {response}
    </>
  ) : (
    <HalfSplit
      direction="vertical"
      id="net.http.request.v4"
      minSize={200}
      minOtherSize={160}
      label={t('ui3.net.http.splitLabel')}
    >
      {request}
      {response}
    </HalfSplit>
  );

  return (
    <>
      {compact ? (
        <PanelLayout className="overflow-y-auto">
          {showSide && sidebar}
          {main}
        </PanelLayout>
      ) : (
        <PanelLayout>
          {showSide ? (
            <SplitPane
              direction="horizontal"
              gap
              id="net.http.sidebar"
              defaultSize={256}
              minSize={200}
              maxSize={420}
              minOtherSize={420}
              label={t('ui3.net.http.sidebarResize')}
              className="min-h-0 flex-1"
              firstClassName="flex flex-col"
              secondClassName="flex flex-col"
            >
              {sidebar}
              {main}
            </SplitPane>
          ) : (
            main
          )}
        </PanelLayout>
      )}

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
    </>
  );
}

/**
 * One saved request or history entry: method, title, a second line, an action on
 * hover. A full-width list row (the DataTable look: no gaps, no rounding, the
 * selection across the whole row); its action is row-sized.
 */
function SideRow({
  method,
  title,
  subtitle,
  active,
  onOpen,
  action,
}: {
  method: string;
  title: string;
  subtitle: ReactNode;
  active?: boolean;
  onOpen: () => void;
  action: ReactNode;
}) {
  return (
    <div
      className={cn(
        'group flex shrink-0 items-center gap-1 pr-(--pad-x) hover:bg-accent',
        active && 'bg-selection hover:bg-selection',
      )}
    >
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        className="flex min-w-0 flex-1 flex-col py-1 pl-(--pad-x) text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={onOpen}
        title={typeof subtitle === 'string' ? `${title}\n${subtitle}` : title}
      >
        <span className="flex w-full min-w-0 items-center gap-2 text-body">
          <span className="w-14 shrink-0 font-mono text-mono text-muted-foreground">{method}</span>
          <span className="truncate">{title}</span>
        </span>
        <span className="truncate text-caption text-muted-foreground">{subtitle}</span>
      </button>
      <ControlSizeProvider size="sm">
        <span className="shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
          {action}
        </span>
      </ControlSizeProvider>
    </div>
  );
}

/** First load of the saved requests / history: rows of the same two-line shape. */
function TwoLineSkeleton() {
  return (
    <div role="status" aria-busy="true" className="flex flex-col py-1">
      <span className="sr-only">{t('ui.loading')}</span>
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex shrink-0 flex-col gap-1.5 px-(--pad-x) py-2">
          <span className="flex items-center gap-2">
            <Skeleton className="h-3 w-10" />
            <Skeleton className={cn('h-3', i % 2 ? 'w-1/2' : 'w-2/3')} />
          </span>
          <Skeleton className="h-2.5 w-3/4 opacity-70" />
        </div>
      ))}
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
