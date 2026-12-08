import { useCallback, useState, type FormEvent } from 'react';
import { ArrowUpRight, History, Play, Trash2 } from 'lucide-react';
import type { DiagRequest, DiagResult, DnsType } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Field, TextInput } from '../../../components/Field';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { useLayout } from '../../../stores/layout';
import { toast } from '../../../stores/toasts';
import { netApi } from './api';
import { DiagResultView } from './DiagResultView';
import { diagSummary } from './model';
import { SourcePicker, errorText } from './parts';
import { useLoader } from './useLoader';
import { DEFAULT_DIAG, defaultDraft, useNetUi, type DiagForm, type DiagTool } from './store';

const TOOLS: { id: DiagTool; label: MessageKey }[] = [
  { id: 'ping', label: 'net.tool.ping' },
  { id: 'ports', label: 'net.tool.ports' },
  { id: 'dns', label: 'net.tool.dns' },
  { id: 'trace', label: 'net.tool.trace' },
  { id: 'route', label: 'net.tool.route' },
  { id: 'tls', label: 'net.tool.tls' },
];

const DNS_TYPES: DnsType[] = ['A', 'AAAA', 'MX', 'TXT', 'NS', 'CNAME', 'SOA', 'PTR', 'SRV', 'CAA'];

/** The form → a request (the core validates it again). */
export function toRequest(f: DiagForm): DiagRequest {
  switch (f.tool) {
    case 'ping':
      return { tool: 'ping', host: f.host.trim(), count: f.count };
    case 'trace':
      return { tool: 'trace', host: f.host.trim(), maxHops: f.maxHops };
    case 'dns':
      return {
        tool: 'dns',
        name: f.dnsName.trim(),
        recordType: f.dnsType as DnsType,
        server: f.dnsServer.trim() || null,
      };
    case 'ports':
      return { tool: 'ports', host: f.host.trim(), ports: f.ports, timeoutMs: f.portTimeoutMs };
    case 'route':
      return { tool: 'route', destination: f.host.trim() };
    case 'tls':
      return {
        tool: 'tls',
        host: f.host.trim(),
        port: f.tlsPort,
        serverName: f.serverName.trim() || null,
      };
  }
}

const toolOf = (r: DiagRequest): DiagTool => r.tool as DiagTool;

const when = (at: number) =>
  new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

/**
 * Network Diagnostics (ТЗ §10): ping, TCP ports (and allowed ranges), DNS,
 * traceroute, route lookup and TLS check, from this computer or from the
 * server; each result is structured, timed, kept in the history with the
 * tool's own output. HTTP requests open in the HTTP client.
 */
export function NetDiagnosticsView({
  sessionId,
  tabId,
  compact,
}: {
  sessionId: string;
  tabId: string;
  compact?: boolean;
}) {
  const form = useNetUi((s) => s.diag[tabId] ?? DEFAULT_DIAG);
  const patch = useNetUi((s) => s.patchDiag);
  const shown = useNetUi((s) => s.shown[tabId] ?? null);
  const show = useNetUi((s) => s.show);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(!compact);
  // The history is a convenience: when it cannot be read the checks still work.
  const loadHistory = useCallback(() => netApi.diagHistory(), []);
  const { data: historyData, reload: reloadHistory } = useLoader<DiagResult[]>(loadHistory);
  const history = historyData ?? [];

  const set = (p: Partial<DiagForm>) => patch(tabId, p);
  const run = async (e?: FormEvent) => {
    e?.preventDefault();
    setRunning(true);
    setError(null);
    try {
      const r = await netApi.diagnose(
        form.source,
        form.source === 'server' ? sessionId : null,
        toRequest(form),
      );
      show(tabId, r);
      reloadHistory();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRunning(false);
    }
  };

  const openHttp = () => {
    const host = (form.tool === 'dns' ? form.dnsName : form.host).trim();
    const ui = useNetUi.getState();
    const draft = ui.http[tabId] ?? defaultDraft();
    ui.patchHttp(tabId, {
      source: form.source,
      spec: { ...draft.spec, url: host ? `https://${host}/` : draft.spec.url },
    });
    useLayout.getState().setServerView(tabId, { section: 'http' });
  };

  const needsHost = form.tool !== 'dns';
  const hostKey: MessageKey = form.tool === 'route' ? 'net.f.destination' : 'net.f.host';
  const canRun =
    !running &&
    (needsHost ? form.host.trim() !== '' : form.dnsName.trim() !== '') &&
    (form.tool !== 'ports' || form.ports.trim() !== '');

  return (
    <div className={cn('flex gap-3 p-3', compact ? 'flex-col' : 'flex-row')}>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs<DiagTool>
            compact
            aria-label={t('net.tools')}
            value={form.tool}
            onChange={(tool) => {
              set({ tool });
              setError(null);
            }}
            items={TOOLS.map((x) => ({ value: x.id, label: t(x.label) }))}
          />
          <Button size="sm" variant="ghost" icon={<ArrowUpRight size={16} />} onClick={openHttp}>
            {t('net.tool.http')}
          </Button>
        </div>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void run(e)}>
          <Field label={t('net.source')}>
            {() => <SourcePicker value={form.source} onChange={(source) => set({ source })} />}
          </Field>
          {needsHost && (
            <Field label={t(hostKey)} className="w-64">
              {(id) => (
                <TextInput
                  id={id}
                  value={form.host}
                  placeholder="example.com"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => set({ host: e.target.value })}
                />
              )}
            </Field>
          )}
          {form.tool === 'ping' && (
            <Field label={t('net.f.count')} className="w-24">
              {(id) => (
                <TextInput
                  id={id}
                  type="number"
                  min={1}
                  max={20}
                  value={form.count}
                  onChange={(e) => set({ count: Number(e.target.value) || 1 })}
                />
              )}
            </Field>
          )}
          {form.tool === 'trace' && (
            <Field label={t('net.f.maxHops')} className="w-24">
              {(id) => (
                <TextInput
                  id={id}
                  type="number"
                  min={1}
                  max={64}
                  value={form.maxHops}
                  onChange={(e) => set({ maxHops: Number(e.target.value) || 30 })}
                />
              )}
            </Field>
          )}
          {form.tool === 'ports' && (
            <>
              <Field label={t('net.f.ports')} hint={t('net.f.portsHint')} className="w-56">
                {(id) => (
                  <TextInput
                    id={id}
                    value={form.ports}
                    spellCheck={false}
                    onChange={(e) => set({ ports: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t('net.f.timeout')} className="w-28">
                {(id) => (
                  <TextInput
                    id={id}
                    type="number"
                    min={200}
                    max={10000}
                    step={100}
                    value={form.portTimeoutMs}
                    onChange={(e) => set({ portTimeoutMs: Number(e.target.value) || 2000 })}
                  />
                )}
              </Field>
            </>
          )}
          {form.tool === 'dns' && (
            <>
              <Field label={t('net.f.dnsName')} className="w-64">
                {(id) => (
                  <TextInput
                    id={id}
                    value={form.dnsName}
                    placeholder="example.com"
                    spellCheck={false}
                    onChange={(e) => set({ dnsName: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t('net.f.dnsType')}>
                {() => (
                  <Choice<string>
                    label={t('net.f.dnsType')}
                    size="md"
                    className="w-28"
                    value={form.dnsType}
                    onChange={(dnsType) => set({ dnsType })}
                    options={DNS_TYPES.map((x) => ({ value: x, label: x }))}
                  />
                )}
              </Field>
              <Field label={t('net.f.dnsServer')} className="w-44">
                {(id) => (
                  <TextInput
                    id={id}
                    value={form.dnsServer}
                    placeholder={t('net.f.dnsServerSystem')}
                    spellCheck={false}
                    onChange={(e) => set({ dnsServer: e.target.value })}
                  />
                )}
              </Field>
            </>
          )}
          {form.tool === 'tls' && (
            <>
              <Field label={t('net.f.port')} className="w-24">
                {(id) => (
                  <TextInput
                    id={id}
                    type="number"
                    min={1}
                    max={65535}
                    value={form.tlsPort}
                    onChange={(e) => set({ tlsPort: Number(e.target.value) || 443 })}
                  />
                )}
              </Field>
              <Field label={t('net.f.serverName')} className="w-48">
                {(id) => (
                  <TextInput
                    id={id}
                    value={form.serverName}
                    placeholder={t('net.f.serverNameSame')}
                    spellCheck={false}
                    onChange={(e) => set({ serverName: e.target.value })}
                  />
                )}
              </Field>
            </>
          )}
          <Button
            type="submit"
            variant="primary"
            icon={<Play size={16} />}
            busy={running}
            disabled={!canRun}
          >
            {t('net.run')}
          </Button>
        </form>
        {form.source === 'local' && (form.tool === 'ping' || form.tool === 'trace') && (
          <p className="text-caption text-muted-foreground">{t('net.localUtilityHint')}</p>
        )}
        {error && (
          <p role="alert" className="text-body text-destructive">
            {error}
          </p>
        )}
        {shown ? (
          <DiagResultView result={shown} link={{ tabId, sessionId }} />
        ) : (
          !error && <p className="text-body text-muted-foreground">{t('net.diagEmpty')}</p>
        )}
      </div>
      <aside className={cn('flex shrink-0 flex-col gap-2', compact ? 'w-full' : 'w-72')}>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            icon={<History size={16} />}
            aria-expanded={showHistory}
            onClick={() => setShowHistory((v) => !v)}
          >
            {t('net.history', { n: history.length })}
          </Button>
          <span className="flex-1" />
          {history.length > 0 && (
            <IconButton
              label={t('net.historyClear')}
              icon={<Trash2 size={16} />}
              onClick={() =>
                void netApi.diagHistoryClear().then(
                  () => reloadHistory(),
                  (e: unknown) => toast.error(errorText(e)),
                )
              }
            />
          )}
        </div>
        {showHistory && (
          <ul className="flex max-h-[60vh] flex-col overflow-auto rounded-md border border-border">
            {history.length === 0 && (
              <li className="px-3 py-2 text-caption text-muted-foreground">
                {t('net.historyEmpty')}
              </li>
            )}
            {history.map((h) => (
              <li key={h.id}>
                <button
                  type="button"
                  className={cn(
                    'flex w-full flex-col items-start gap-0.5 border-b border-border/60 px-3 py-1.5 text-left hover:bg-muted/60',
                    shown?.id === h.id && 'bg-primary/10',
                  )}
                  onClick={() => {
                    show(tabId, h);
                    set({ tool: toolOf(h.request) });
                  }}
                >
                  <span className="flex w-full items-center gap-2 text-body">
                    <span className="font-medium">
                      {t(TOOLS.find((x) => x.id === toolOf(h.request))!.label)}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-mono">
                      {targetOf(h.request)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'text-caption',
                      h.failure ? 'text-destructive' : 'text-muted-foreground',
                    )}
                  >
                    {diagSummary(h)} ·{' '}
                    {h.source === 'local'
                      ? t('net.source.local')
                      : (h.server ?? t('net.source.server'))}{' '}
                    · {when(h.startedAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

export function targetOf(r: DiagRequest): string {
  switch (r.tool) {
    case 'ping':
    case 'trace':
      return r.host;
    case 'dns':
      return `${r.name} ${r.recordType}`;
    case 'ports':
      return `${r.host}:${r.ports}`;
    case 'route':
      return r.destination;
    case 'tls':
      return `${r.host}:${r.port}`;
  }
}
