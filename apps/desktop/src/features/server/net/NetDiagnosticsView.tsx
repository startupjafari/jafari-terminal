import { useCallback, useId, useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  Globe,
  History,
  Play,
  Plug,
  Radio,
  Route,
  ShieldCheck,
  Trash2,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import type { DiagRequest, DiagResult, DnsType } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../../app/confirm';
import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Field, TextInput } from '../../../components/Field';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { LoadingState } from '../../../shared/ui/loading-state';
import { ListSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { Toolbar, ToolbarSpacer } from '../../../shared/ui/toolbar';
import { useLayout } from '../../../stores/layout';
import { toast } from '../../../stores/toasts';
import { netApi } from './api';
import { DiagResultView } from './DiagResultView';
import { diagSummary } from './model';
import { SourceBadge, SourcePicker, errorText, useServerName } from './parts';
import { useLoader } from './useLoader';
import { DEFAULT_DIAG, defaultDraft, useNetUi, type DiagForm, type DiagTool } from './store';

const TOOLS: { id: DiagTool; label: MessageKey; hint: MessageKey; icon: LucideIcon }[] = [
  { id: 'ping', label: 'net.tool.ping', hint: 'ui3.net.toolHint.ping', icon: Radio },
  { id: 'ports', label: 'net.tool.ports', hint: 'ui3.net.toolHint.ports', icon: Plug },
  { id: 'dns', label: 'net.tool.dns', hint: 'ui3.net.toolHint.dns', icon: Globe },
  { id: 'trace', label: 'net.tool.trace', hint: 'ui3.net.toolHint.trace', icon: Waypoints },
  { id: 'route', label: 'net.tool.route', hint: 'ui3.net.toolHint.route', icon: Route },
  { id: 'tls', label: 'net.tool.tls', hint: 'ui3.net.toolHint.tls', icon: ShieldCheck },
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
 * Network Diagnostics (ТЗ §27): ping, TCP ports (and allowed ranges), DNS,
 * traceroute, route lookup and TLS check, from this computer or from the
 * server. Parameters panel (one form per tool, the place it runs named) and
 * the history of checks on the left; the result on the right — status,
 * figures, details and the tool's own output, folded. Nothing runs by itself:
 * a link or a port only fills the form.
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
  const serverName = useServerName(sessionId);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The history is a convenience: when it cannot be read the checks still work.
  const loadHistory = useCallback(() => netApi.diagHistory(), []);
  const {
    data: historyData,
    error: historyError,
    reload: reloadHistory,
  } = useLoader<DiagResult[]>(loadHistory);
  const history = historyData ?? [];

  const formId = useId();

  const set = (p: Partial<DiagForm>) => patch(tabId, p);
  // Wiping the local history of checks is final: asked first (ADR-0035 §8).
  const clearHistory = async () => {
    const ok = await confirmDestructive({
      title: t('ui3.net.diag.clearHistoryQ'),
      message: t('ui3.net.diag.clearHistoryMsg', { n: history.length }),
      action: t('ui3.net.diag.clearHistory'),
    });
    if (!ok) return;
    netApi.diagHistoryClear().then(
      () => reloadHistory(),
      (e: unknown) => toast.error(errorText(e)),
    );
  };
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
  const tool = TOOLS.find((x) => x.id === form.tool) ?? TOOLS[0]!;
  const ToolIcon = tool.icon;

  const params = (
    <form
      id={formId}
      className="flex flex-col gap-3"
      aria-label={t('ui3.net.params')}
      onSubmit={(e) => void run(e)}
    >
      <p className="text-caption text-muted-foreground">{t(tool.hint)}</p>
      <Field label={t('net.source')}>
        {() => (
          <SourcePicker
            className="w-full"
            value={form.source}
            serverName={serverName}
            onChange={(source) => set({ source })}
          />
        )}
      </Field>
      {needsHost && (
        <Field label={t(hostKey)}>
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
        <Field label={t('net.f.count')} className="w-32">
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
        <Field label={t('net.f.maxHops')} className="w-32">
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
          <Field label={t('net.f.ports')} hint={t('net.f.portsHint')}>
            {(id) => (
              <TextInput
                id={id}
                value={form.ports}
                spellCheck={false}
                onChange={(e) => set({ ports: e.target.value })}
              />
            )}
          </Field>
          <Field label={t('net.f.timeout')} className="w-32">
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
          <Field label={t('net.f.dnsName')}>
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
          <div className="flex gap-2">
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
            <Field label={t('net.f.dnsServer')} className="min-w-0 flex-1">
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
          </div>
        </>
      )}
      {form.tool === 'tls' && (
        <div className="flex gap-2">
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
          <Field label={t('net.f.serverName')} className="min-w-0 flex-1">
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
        </div>
      )}
      {form.source === 'local' && (form.tool === 'ping' || form.tool === 'trace') && (
        <p className="text-caption text-muted-foreground">{t('net.localUtilityHint')}</p>
      )}
    </form>
  );

  // The one primary action of the parameters panel (ADR-0035 §8).
  const runButton = (
    <Button
      type="submit"
      form={formId}
      variant="primary"
      icon={<Play className="size-(--icon)" />}
      busy={running}
      disabled={!canRun}
    >
      {t('net.run')}
    </Button>
  );

  const willRunOn = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="shrink-0">{t('ui3.net.willRunOn')}</span>
      <SourceBadge source={form.source} server={serverName} className="min-w-0" />
    </span>
  );

  const paramsPanel = (
    <Panel
      className={compact ? 'shrink-0' : 'shrink grow-0 basis-auto'}
      aria-label={t('ui3.net.params')}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <ToolIcon className="size-(--icon) shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{t(tool.label)}</span>
        </span>
      }
      actions={runButton}
      footer={willRunOn}
      padded
      scroll={!compact}
    >
      {params}
    </Panel>
  );

  const historyPane = (
    <Panel
      className={compact ? 'shrink-0' : 'min-h-40 flex-1 basis-0'}
      aria-label={t('ui3.net.historyTitle')}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <History className="size-(--icon) shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{t('net.history', { n: history.length })}</span>
        </span>
      }
      actions={
        history.length > 0 ? (
          <IconButton
            label={t('net.historyClear')}
            variant="danger"
            icon={<Trash2 className="size-(--icon)" />}
            onClick={() => void clearHistory()}
          />
        ) : undefined
      }
    >
      {historyData === null && !historyError ? (
        <ListSkeleton rows={4} />
      ) : history.length === 0 ? (
        <EmptyState icon={<History />} title={t('net.historyEmpty')} />
      ) : (
        <ul className={cn('flex flex-col overflow-auto', compact ? 'max-h-64' : 'min-h-0 flex-1')}>
          {history.map((h) => {
            const hTool = TOOLS.find((x) => x.id === toolOf(h.request));
            return (
              <li key={h.id}>
                <button
                  type="button"
                  aria-current={shown?.id === h.id ? 'true' : undefined}
                  className={cn(
                    'flex w-full flex-col items-start gap-0.5 border-b border-border/60 px-(--pad-x) py-1.5 text-left hover:bg-accent',
                    shown?.id === h.id && 'bg-selection',
                  )}
                  onClick={() => {
                    show(tabId, h);
                    set({ tool: toolOf(h.request) });
                  }}
                >
                  <span className="flex w-full min-w-0 items-center gap-2 text-body">
                    <StatusIndicator
                      status={h.failure ? 'error' : 'ok'}
                      title={h.failure ? t('net.result.failed') : t('net.result.ok')}
                    />
                    <span className="shrink-0 font-medium">
                      {hTool ? t(hTool.label) : h.request.tool}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-mono">
                      {targetOf(h.request)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'w-full truncate text-caption',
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
            );
          })}
        </ul>
      )}
    </Panel>
  );

  const results = (
    <Panel
      className={compact ? 'shrink-0' : 'flex-1'}
      aria-label={t('ui3.net.results')}
      title={t('ui3.net.results')}
      padded
      scroll={!compact}
      bodyClassName="gap-3"
    >
      {running ? (
        // The shape of a result while the check runs: its status line and output.
        <>
          <LoadingState
            variant="inline"
            label={t('ui3.net.running', {
              target: t(tool.label),
              where:
                form.source === 'local'
                  ? t('net.source.local')
                  : serverName || t('net.source.server'),
            })}
          />
          <TextSkeleton lines={12} className="p-0" />
        </>
      ) : (
        <>
          {error && (
            <ErrorState
              variant="inline"
              title={t('ui3.net.runFailed')}
              message={error}
              onRetry={canRun ? () => void run() : undefined}
              retryLabel={t('net.retry')}
            />
          )}
          {shown ? (
            <DiagResultView result={shown} link={{ tabId, sessionId }} />
          ) : (
            !error && (
              <EmptyState
                icon={<ToolIcon />}
                title={t('ui3.net.noResultYet')}
                description={t('ui3.net.noAutoRun')}
              />
            )
          )}
        </>
      )}
    </Panel>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('net.tools')}>
        <SegmentedTabs<DiagTool>
          compact
          aria-label={t('net.tools')}
          value={form.tool}
          onChange={(next) => {
            set({ tool: next });
            setError(null);
          }}
          items={TOOLS.map((x) => ({ value: x.id, label: t(x.label), icon: x.icon }))}
        />
        <ToolbarSpacer />
        <Button
          variant="secondary"
          icon={<ArrowUpRight className="size-(--icon)" />}
          onClick={openHttp}
          title={t('ui3.net.openHttpHint')}
        >
          {t('net.tool.http')}
        </Button>
      </Toolbar>
      {compact ? (
        <PanelLayout className="overflow-y-auto">
          {paramsPanel}
          {results}
          {historyPane}
        </PanelLayout>
      ) : (
        <PanelLayout>
          <SplitPane
            direction="horizontal"
            gap
            id="net.diag.params"
            defaultSize={320}
            minSize={260}
            maxSize={520}
            minOtherSize={320}
            label={t('ui3.net.paramsResize')}
            className="min-h-0 flex-1"
            firstClassName="flex flex-col gap-(--panel-gap)"
            secondClassName="flex flex-col"
          >
            <>
              {paramsPanel}
              {historyPane}
            </>
            {results}
          </SplitPane>
        </PanelLayout>
      )}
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
