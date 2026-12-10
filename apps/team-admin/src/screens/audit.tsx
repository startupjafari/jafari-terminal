import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Download, ScrollText, ShieldAlert, ShieldCheck, ShieldX, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  AuditQuery,
  AuditRecord,
  AuditVerification,
  Member,
  TeamServer,
} from '@jafari-terminal/shared-types/team';

import {
  EMPTY_AUDIT_FILTERS,
  filtersToQuery,
  hasAuditFilters,
  type AuditFilters,
} from '../api/audit-query';
import { errorDetails, errorMessage } from '../api/errors';
import { useApi } from '../app/api-context';
import { canManage } from '../app/nav';
import { navigate, useLocation } from '../app/router';
import { useMe } from '../app/session';
import { AuditFacts, auditColumns, auditRowClass } from '../components/audit-bits';
import { AuditGatewayLinks } from '../components/gateway-bits';
import { AuditSourceBadge, EnvBadge } from '../components/badges';
import { CodeBlock, CopyIconButton } from '../components/copy';
import { DataTable } from '../components/data-table';
import { countActive, FilterField, FilterPanel, FilterToggle } from '../components/filter-panel';
import { DetailsList } from '../components/layout';
import { CARD_SURFACE, Page } from '../components/page';
import { t, type MessageKey } from '../i18n';
import {
  AUDIT_KIND_BYPASS,
  AUDIT_SOURCES,
  auditFacts,
  isBreakGlass,
  isBypassLogin,
  isUnverified,
  KNOWN_AUDIT_KINDS,
} from '../lib/audit';
import { auditToCsv, downloadText } from '../lib/csv';
import { formatTime, isoTime } from '../lib/format';
import { ENVIRONMENTS } from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { TableSkeleton } from '../ui/skeletons';

const PAGE_SIZE = 50;
const EXPORT_PAGE_SIZE = 500;
/** Export stops here and says so: a browser tab is not the tool for millions of rows. */
const EXPORT_MAX_RECORDS = 50_000;
const ANY = '__any';

/**
 * Every filter of the contract's `AuditQuery`, as eight equal cells (4 × 2, then
 * 2 × 4): seven fields and the «bypass logins» preset; «Reset» is in the panel's
 * header. Member and server are pickers when the lists are available
 * (owner/admin); an auditor may not list members or servers, so for them these
 * are id fields.
 */
export function AuditFilterBar({
  filters,
  onChange,
  members,
  servers,
}: {
  filters: AuditFilters;
  onChange: (next: AuditFilters) => void;
  members?: readonly Member[];
  servers?: readonly TeamServer[];
}) {
  const kindsId = useId();
  const set = (patch: Partial<AuditFilters>) => onChange({ ...filters, ...patch });
  const pick = (value: string) => (value === ANY ? '' : value);
  return (
    <FilterPanel
      label={t('audit.filters')}
      active={countActive(filters)}
      onReset={() => onChange(EMPTY_AUDIT_FILTERS)}
      note={t('audit.sourceLegend')}
    >
      <FilterToggle
        caption={t('filterPanel.quick')}
        pressed={filters.kind === AUDIT_KIND_BYPASS}
        icon={<ShieldAlert aria-hidden />}
        onToggle={() =>
          set({ kind: filters.kind === AUDIT_KIND_BYPASS ? '' : AUDIT_KIND_BYPASS, source: '' })
        }
      >
        {t('audit.filter.bypass')}
      </FilterToggle>
      <FilterField label={t('audit.filter.member')}>
        {(id) =>
          members ? (
            <Select
              value={filters.memberId || ANY}
              onValueChange={(v) => set({ memberId: pick(v) })}
            >
              <SelectTrigger id={id}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
                {members.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.login}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              id={id}
              value={filters.memberId}
              placeholder={t('audit.filter.idPlaceholder')}
              className="font-mono"
              onChange={(e) => set({ memberId: e.target.value })}
            />
          )
        }
      </FilterField>
      <FilterField label={t('audit.filter.server')}>
        {(id) =>
          servers ? (
            <Select
              value={filters.serverId || ANY}
              onValueChange={(v) => set({ serverId: pick(v) })}
            >
              <SelectTrigger id={id}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
                {servers.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              id={id}
              value={filters.serverId}
              placeholder={t('audit.filter.idPlaceholder')}
              className="font-mono"
              onChange={(e) => set({ serverId: e.target.value })}
            />
          )
        }
      </FilterField>
      <FilterField label={t('audit.filter.kind')}>
        {(id) => (
          <>
            <Input
              id={id}
              value={filters.kind}
              list={kindsId}
              placeholder="certificate.issue"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => set({ kind: e.target.value })}
            />
            <datalist id={kindsId}>
              {KNOWN_AUDIT_KINDS.map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
          </>
        )}
      </FilterField>
      <FilterField label={t('audit.filter.source')}>
        {(id) => (
          <Select value={filters.source || ANY} onValueChange={(v) => set({ source: pick(v) })}>
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
              {AUDIT_SOURCES.map((s) => (
                <SelectItem key={s} value={s}>
                  {t(`audit.source.${s}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
      <FilterField label={t('audit.filter.environment')}>
        {(id) => (
          <Select
            value={filters.environment || ANY}
            onValueChange={(v) => set({ environment: pick(v) })}
          >
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>{t('audit.filter.any')}</SelectItem>
              {ENVIRONMENTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {t(`env.${e}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
      <FilterField label={t('audit.filter.from')}>
        {(id) => (
          <Input
            id={id}
            type="datetime-local"
            value={filters.from}
            max={filters.to || undefined}
            onChange={(e) => set({ from: e.target.value })}
          />
        )}
      </FilterField>
      <FilterField label={t('audit.filter.to')}>
        {(id) => (
          <Input
            id={id}
            type="datetime-local"
            value={filters.to}
            min={filters.from || undefined}
            onChange={(e) => set({ to: e.target.value })}
          />
        )}
      </FilterField>
    </FilterPanel>
  );
}

interface Loaded {
  items: AuditRecord[];
  next: string | null;
}

/** `?seq=…` of a deep link to one record: a positive integer, or undefined. */
export function parseAuditSeq(value: string | null): number | undefined {
  if (!value || !/^\d{1,15}$/.test(value)) return undefined;
  const seq = Number(value);
  return seq > 0 ? seq : undefined;
}

/**
 * The page that starts at record `seq`. The contract has no «record by seq»
 * call or filter; the log is paged newest first and the page cursor is the
 * sequence number to continue below (`audit_list`: `before_seq`), so the
 * cursor `seq + 1` without filters answers the record first, then the ones
 * before it. Should a server ever answer something else, the screen says the
 * record was not found instead of showing a wrong one.
 */
function focusQuery(seq: number, cursor: string | null): Partial<AuditQuery> {
  return { cursor: cursor ?? String(seq + 1), limit: PAGE_SIZE };
}

export function AuditScreen() {
  const api = useApi();
  const me = useMe();
  const admin = canManage(me.member.role);
  // Pickers for the filters; an auditor gets id fields instead (lists are admin-only).
  const lookups = useQuery(
    async () =>
      admin
        ? { members: await api.listMembers(), servers: await api.listServers() }
        : { members: undefined, servers: undefined },
    `lookups-${admin}`,
  );

  // Deep links (notifications, break-glass): `/audit?kind=…&serverId=…&memberId=…`,
  // or `/audit?seq=…` for one record (the URL is the state: leaving drops it).
  const location = useLocation();
  const focusSeq = parseAuditSeq(location.search.get('seq'));
  const leaveFocus = useCallback(() => navigate('/audit', { replace: true }), []);
  const [filters, setFilters] = useState<AuditFilters>(() => ({
    ...EMPTY_AUDIT_FILTERS,
    kind: location.search.get('kind') ?? '',
    serverId: location.search.get('serverId') ?? '',
    memberId: location.search.get('memberId') ?? '',
  }));
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<AuditRecord>();
  const [verification, setVerification] = useState<AuditVerification>();
  const verify = useAction();
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);

  const loadFirst = useCallback(
    (f: AuditFilters, focus: number | undefined) => {
      const id = (seq.current += 1);
      setLoading(true);
      setError(undefined);
      api
        .audit(
          focus === undefined ? filtersToQuery(f, { limit: PAGE_SIZE }) : focusQuery(focus, null),
        )
        .then(
          (page) => {
            if (seq.current !== id) return;
            setLoaded({ items: page.items, next: page.next });
            setLoading(false);
            // A deep link to a record opens it.
            if (focus !== undefined && page.items[0]?.seq === focus) setSelected(page.items[0]);
          },
          (e: unknown) => {
            if (seq.current !== id) return;
            setError(e);
            setLoading(false);
          },
        );
    },
    [api],
  );

  // Typing in a filter re-queries after a short pause, not on every key.
  useEffect(() => {
    const timer = setTimeout(() => loadFirst(filters, focusSeq), 250);
    return () => clearTimeout(timer);
  }, [filters, focusSeq, loadFirst]);

  const loadMore = async () => {
    if (!loaded?.next) return;
    const id = seq.current;
    setLoadingMore(true);
    try {
      const page = await api.audit(
        focusSeq === undefined
          ? filtersToQuery(filters, { cursor: loaded.next, limit: PAGE_SIZE })
          : focusQuery(focusSeq, loaded.next),
      );
      if (seq.current === id) {
        setLoaded({ items: [...loaded.items, ...page.items], next: page.next });
      }
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      const records: AuditRecord[] = [];
      let cursor: string | null = null;
      let truncated = false;
      for (;;) {
        const page = await api.audit(filtersToQuery(filters, { cursor, limit: EXPORT_PAGE_SIZE }));
        records.push(...page.items);
        cursor = page.next;
        if (!cursor || page.items.length === 0) break;
        if (records.length >= EXPORT_MAX_RECORDS) {
          truncated = true;
          break;
        }
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      downloadText(`jafari-team-audit-${stamp}.csv`, auditToCsv(records));
      if (truncated) toast.warning(t('audit.export.truncated', { n: records.length }));
      else toast.success(t('audit.export.done', { n: records.length }));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const runVerify = () =>
    void verify.run(async () => {
      setVerification(await api.verifyAudit());
    });

  const items = loaded?.items ?? [];
  const focusFound = focusSeq !== undefined && items[0]?.seq === focusSeq;
  return (
    <Page
      title={t('nav.audit')}
      subtitle={t('audit.subtitle')}
      actions={
        <>
          <AuditFilterBar
            filters={filters}
            onChange={(next) => {
              setFilters(next);
              // Filtering is about the whole log again.
              if (focusSeq !== undefined) leaveFocus();
            }}
            members={lookups.data?.members}
            servers={lookups.data?.servers}
          />
          <Button variant="outline" loading={verify.busy} onClick={runVerify}>
            <ShieldCheck aria-hidden />
            {t('audit.verify.action')}
          </Button>
          <Button variant="outline" loading={exporting} onClick={() => void exportCsv()}>
            <Download aria-hidden />
            {t('audit.export.action')}
          </Button>
        </>
      }
    >
      {verification && (
        <VerificationBanner result={verification} onClose={() => setVerification(undefined)} />
      )}

      {focusSeq !== undefined && loaded && !loading && error === undefined && (
        <Alert variant="info" role="status" className="shrink-0">
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 text-foreground">
            <span className="min-w-0 flex-1">
              {focusFound
                ? t('audit.focus.status', { seq: focusSeq })
                : t('audit.focus.missing', { seq: focusSeq })}
            </span>
            <Button variant="link" className="h-auto p-0" onClick={leaveFocus}>
              {t('audit.focus.leave')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {loading && !loaded ? (
        <div
          data-slot="query-loading"
          className={cn(CARD_SURFACE, 'flex min-w-0 flex-[1_0_auto] flex-col overflow-hidden')}
        >
          <TableSkeleton rows={8} columns={5} className="flex-none" />
        </div>
      ) : error !== undefined ? (
        <ErrorState
          message={errorMessage(error)}
          details={errorDetails(error)}
          onRetry={() => loadFirst(filters, focusSeq)}
          retrying={loading}
          className={CARD_SURFACE}
        />
      ) : items.length === 0 ? (
        hasAuditFilters(filters) || focusSeq !== undefined ? (
          <EmptyState
            kind="filtered"
            bordered
            onResetFilter={() => {
              setFilters(EMPTY_AUDIT_FILTERS);
              if (focusSeq !== undefined) leaveFocus();
            }}
          />
        ) : (
          <EmptyState bordered icon={<ScrollText />} title={t('audit.empty')} />
        )
      ) : (
        <DataTable
          fill
          caption={t('nav.audit')}
          columns={auditColumns({ seq: true })}
          rows={items}
          rowKey={(r) => String(r.seq)}
          onRowClick={setSelected}
          rowClassName={(r) =>
            focusFound && r.seq === focusSeq
              ? cn(auditRowClass(r), 'bg-selection')
              : auditRowClass(r)
          }
          isCurrent={(r) => focusFound && r.seq === focusSeq}
          rowLabel={(r) => t('audit.rowLabel', { seq: r.seq, kind: r.kind })}
          className={loading ? 'opacity-60' : undefined}
          footer={
            <>
              <p role="status" className="min-w-0 flex-1 tabular-nums">
                {loaded?.next
                  ? t('audit.shown.more', { n: items.length })
                  : t('audit.shown.all', { n: items.length })}
              </p>
              {loaded?.next && (
                <Button variant="outline" loading={loadingMore} onClick={() => void loadMore()}>
                  {t('audit.loadMore')}
                </Button>
              )}
            </>
          }
        />
      )}

      <RecordDrawer record={selected} onClose={() => setSelected(undefined)} />
    </Page>
  );
}

function VerificationBanner({
  result,
  onClose,
}: {
  result: AuditVerification;
  onClose: () => void;
}) {
  const hint = result.ok
    ? t('audit.verify.okHint')
    : t('audit.verify.brokenHint', { n: result.records });
  // One compact strip above the table: the verdict, the explanation in one line (the whole
  // text on hover) and the head hash with its copy button. It must not push the table
  // down by a card's height: the table is what the page is for.
  return (
    <div
      role="status"
      data-ok={result.ok}
      className={cn(
        'flex min-h-12 shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border px-4 py-2 text-sm',
        result.ok ? 'border-success/30 bg-success/10' : 'border-destructive/30 bg-destructive/10',
      )}
    >
      <div className="flex min-w-0 flex-[1_1_22rem] items-center gap-3">
        {result.ok ? (
          <ShieldCheck className="size-4 shrink-0 text-success" aria-hidden />
        ) : (
          <ShieldX className="size-4 shrink-0 text-destructive" aria-hidden />
        )}
        <div className="min-w-0">
          <p
            className={cn(
              'truncate leading-5 font-semibold',
              result.ok ? 'text-success' : 'text-destructive',
            )}
          >
            {result.ok
              ? t('audit.verify.ok', { n: result.records })
              : t('audit.verify.broken', { seq: result.brokenAt ?? '?' })}
          </p>
          <p className="truncate text-xs leading-4 text-muted-foreground" title={hint}>
            {hint}
          </p>
        </div>
      </div>
      <div className="flex min-w-0 flex-[0_1_auto] items-center gap-2">
        {result.headHash && (
          <>
            <span className="shrink-0 text-xs text-muted-foreground">{t('audit.verify.head')}</span>
            <code
              className="min-w-0 truncate rounded-md bg-background/60 px-2 py-1 font-mono text-xs"
              title={result.headHash}
            >
              {result.headHash}
            </code>
            <CopyIconButton value={result.headHash} label={t('audit.copyHash')} />
          </>
        )}
        <IconButton label={t('common.close')} icon={<X />} size="sm" onClick={onClose} />
      </div>
    </div>
  );
}

const ID = 'ml-2 font-mono text-xs text-muted-foreground break-all';

/** Full record in a modal window: every field of `AuditRecord`, the details as JSON, the hash. */
function RecordDrawer({
  record,
  onClose,
}: {
  record: AuditRecord | undefined;
  onClose: () => void;
}) {
  return (
    <Dialog open={record !== undefined} onOpenChange={(open) => !open && onClose()}>
      {record && (
        <DialogContent
          size="lg"
          // Focus the window itself, not its first button (whose tooltip would open).
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('audit.record.title', { seq: record.seq })}</DialogTitle>
            <DialogDescription className="font-mono text-mono break-all">
              {record.kind}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            {isBreakGlass(record) && (
              <Alert role="note" variant="destructive" className="shrink-0 border-destructive">
                <AlertDescription className="font-medium text-foreground">
                  {t('audit.breakGlass.hint')}
                </AlertDescription>
              </Alert>
            )}
            {isUnverified(record) && (
              <Alert role="note" variant="warning" className="shrink-0">
                <AlertDescription className="block text-foreground">
                  <strong>{t('audit.unverified')}.</strong> {t('audit.unverified.hint')}
                </AlertDescription>
              </Alert>
            )}
            {isBypassLogin(record) && (
              <Alert role="note" variant="destructive" className="shrink-0">
                <AlertDescription className="block text-foreground">
                  <strong>{t('audit.kind.bypass')}.</strong> {t('audit.kind.bypass.hint')}
                </AlertDescription>
              </Alert>
            )}
            {record.source === 'client' && (
              <Alert role="note" variant="warning" className="shrink-0">
                <AlertDescription className="text-foreground">
                  {t('audit.record.clientNote')}
                </AlertDescription>
              </Alert>
            )}
            <DetailsList
              layout="rows"
              className="shrink-0"
              items={[
                {
                  label: t('audit.col.at'),
                  value: (
                    <>
                      {formatTime(record.at)}
                      <span className={ID}>{isoTime(record.at)}</span>
                    </>
                  ),
                },
                {
                  label: t('audit.col.source'),
                  value: <AuditSourceBadge source={record.source} />,
                },
                {
                  label: t('audit.col.member'),
                  value: (
                    <>
                      {record.memberLogin ?? '—'}
                      {record.memberId && <span className={ID}>{record.memberId}</span>}
                    </>
                  ),
                },
                {
                  label: t('audit.record.device'),
                  value: record.deviceId ? (
                    <span className="font-mono text-mono break-all">{record.deviceId}</span>
                  ) : (
                    '—'
                  ),
                },
                {
                  label: t('audit.col.server'),
                  value: (
                    <>
                      {record.serverName ?? '—'}
                      {record.environment && <EnvBadge env={record.environment} className="ml-2" />}
                      {record.serverId && <span className={ID}>{record.serverId}</span>}
                    </>
                  ),
                },
              ]}
            />
            <RecordBlock title={t('audit.facts')} hidden={auditFacts(record).length === 0}>
              <AuditFacts record={record} />
            </RecordBlock>
            <AuditGatewayLinks record={record} className="shrink-0" />
            <RecordBlock title={t('audit.col.details')}>
              <CodeBlock
                value={JSON.stringify(record.details ?? {}, null, 2)}
                copyLabel={t('audit.record.copyDetails')}
              />
            </RecordBlock>
            <RecordBlock title={t('audit.record.hash')}>
              <CodeBlock value={record.hash} copyLabel={t('audit.copyHash')} />
              <p className="text-xs leading-4 text-muted-foreground">
                {t('audit.record.hashHint')}
              </p>
            </RecordBlock>
          </DialogBody>
        </DialogContent>
      )}
    </Dialog>
  );
}

/** A titled block of the record window: the same caption line and 8 px under it. */
function RecordBlock({
  title,
  hidden,
  children,
}: {
  title: string;
  hidden?: boolean;
  children: React.ReactNode;
}) {
  if (hidden) return null;
  return (
    <section className="flex min-w-0 shrink-0 flex-col gap-2">
      <h3 className="text-sm leading-5 font-semibold">{title}</h3>
      {children}
    </section>
  );
}
