import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Download, FilterX, ScrollText, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react';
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
import { CodeBlock } from '../components/copy';
import { DataTable } from '../components/data-table';
import { Page } from '../components/page';
import { t, type MessageKey } from '../i18n';
import {
  AUDIT_KIND_BYPASS,
  AUDIT_SOURCES,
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
import { Button } from '../ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { LoadingState } from '../ui/loading-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

const PAGE_SIZE = 50;
const EXPORT_PAGE_SIZE = 500;
/** Export stops here and says so: a browser tab is not the tool for millions of rows. */
const EXPORT_MAX_RECORDS = 50_000;
const ANY = '__any';

function FilterField({
  label,
  children,
}: {
  label: string;
  children: (id: string) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-caption text-muted-foreground">
        {label}
      </Label>
      {children(id)}
    </div>
  );
}

/**
 * Every filter of the contract's `AuditQuery`. Member and server are pickers
 * when the lists are available (owner/admin); an auditor may not list members
 * or servers, so for them these are id fields.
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
    <form
      role="search"
      aria-label={t('audit.filters')}
      className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] items-end gap-3 rounded-xl border border-border bg-card p-3"
      onSubmit={(e) => e.preventDefault()}
    >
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
      <Button
        type="button"
        variant="outline"
        aria-pressed={filters.kind === AUDIT_KIND_BYPASS}
        onClick={() =>
          set({ kind: filters.kind === AUDIT_KIND_BYPASS ? '' : AUDIT_KIND_BYPASS, source: '' })
        }
      >
        <ShieldAlert aria-hidden />
        {t('audit.filter.bypass')}
      </Button>
      <Button
        type="button"
        variant="outline"
        disabled={!hasAuditFilters(filters)}
        onClick={() => onChange(EMPTY_AUDIT_FILTERS)}
      >
        <FilterX aria-hidden />
        {t('audit.filter.reset')}
      </Button>
    </form>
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

      <p className="text-caption text-muted-foreground">{t('audit.sourceLegend')}</p>

      {focusSeq !== undefined && loaded && !loading && error === undefined && (
        <p
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-body"
        >
          <span className="min-w-0 flex-1">
            {focusFound
              ? t('audit.focus.status', { seq: focusSeq })
              : t('audit.focus.missing', { seq: focusSeq })}
          </span>
          <Button variant="link" className="h-auto p-0" onClick={leaveFocus}>
            {t('audit.focus.leave')}
          </Button>
        </p>
      )}

      {loading && !loaded ? (
        <div className="rounded-xl border border-border bg-card p-3">
          <LoadingState variant="rows" rows={8} columns={5} />
        </div>
      ) : error !== undefined ? (
        <ErrorState
          message={errorMessage(error)}
          details={errorDetails(error)}
          onRetry={() => loadFirst(filters, focusSeq)}
          retrying={loading}
          className="rounded-xl border border-border bg-card"
        />
      ) : items.length === 0 ? (
        hasAuditFilters(filters) || focusSeq !== undefined ? (
          <EmptyState
            kind="filtered"
            bordered
            fill={false}
            onResetFilter={() => {
              setFilters(EMPTY_AUDIT_FILTERS);
              if (focusSeq !== undefined) leaveFocus();
            }}
          />
        ) : (
          <EmptyState bordered fill={false} icon={<ScrollText />} title={t('audit.empty')} />
        )
      ) : (
        <>
          <DataTable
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
          />
          <div className="flex items-center justify-between gap-3">
            <p className="text-caption text-muted-foreground" role="status">
              {loaded?.next
                ? t('audit.shown.more', { n: items.length })
                : t('audit.shown.all', { n: items.length })}
            </p>
            {loaded?.next && (
              <Button variant="outline" loading={loadingMore} onClick={() => void loadMore()}>
                {t('audit.loadMore')}
              </Button>
            )}
          </div>
        </>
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
  return (
    <div
      role="status"
      data-ok={result.ok}
      className={
        result.ok
          ? 'flex flex-col gap-2 rounded-xl border border-success/40 bg-success/10 p-3'
          : 'flex flex-col gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3'
      }
    >
      <div className="flex items-start justify-between gap-3">
        <p className="flex items-center gap-2 text-heading">
          {result.ok ? (
            <ShieldCheck className="size-(--icon-lg) text-success" aria-hidden />
          ) : (
            <ShieldX className="size-(--icon-lg) text-destructive" aria-hidden />
          )}
          {result.ok
            ? t('audit.verify.ok', { n: result.records })
            : t('audit.verify.broken', { seq: result.brokenAt ?? '?' })}
        </p>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('common.close')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">
        {result.ok ? t('audit.verify.okHint') : t('audit.verify.brokenHint', { n: result.records })}
      </p>
      {result.headHash && (
        <div className="flex flex-col gap-1">
          <p className="text-caption text-muted-foreground">{t('audit.verify.head')}</p>
          <CodeBlock value={result.headHash} copyLabel={t('audit.copyHash')} />
        </div>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-body break-words">{children}</dd>
    </>
  );
}

/** Full record in a side sheet: every field of `AuditRecord`, the details as JSON, the hash. */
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
        <DialogContent className="top-0 right-0 left-auto h-full max-h-none max-w-xl translate-x-0 translate-y-0 rounded-none border-y-0 border-r-0">
          <DialogHeader>
            <DialogTitle>{t('audit.record.title', { seq: record.seq })}</DialogTitle>
            <DialogDescription className="font-mono text-mono">{record.kind}</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            {isBreakGlass(record) && (
              <p
                role="note"
                className="rounded-lg border border-destructive bg-destructive/15 px-3 py-2 text-caption font-medium"
              >
                {t('audit.breakGlass.hint')}
              </p>
            )}
            {isUnverified(record) && (
              <p
                role="note"
                className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption"
              >
                <strong>{t('audit.unverified')}.</strong> {t('audit.unverified.hint')}
              </p>
            )}
            {isBypassLogin(record) && (
              <p
                role="note"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption"
              >
                <strong>{t('audit.kind.bypass')}.</strong> {t('audit.kind.bypass.hint')}
              </p>
            )}
            {record.source === 'client' && (
              <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption">
                {t('audit.record.clientNote')}
              </p>
            )}
            <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-2">
              <Row label={t('audit.col.at')}>
                {formatTime(record.at)}
                <span className="ml-2 font-mono text-mono text-muted-foreground">
                  {isoTime(record.at)}
                </span>
              </Row>
              <Row label={t('audit.col.source')}>
                <AuditSourceBadge source={record.source} />
              </Row>
              <Row label={t('audit.col.member')}>
                {record.memberLogin ?? '—'}
                {record.memberId && (
                  <span className="ml-2 font-mono text-mono text-muted-foreground">
                    {record.memberId}
                  </span>
                )}
              </Row>
              <Row label={t('audit.record.device')}>
                {record.deviceId ? (
                  <span className="font-mono text-mono">{record.deviceId}</span>
                ) : (
                  '—'
                )}
              </Row>
              <Row label={t('audit.col.server')}>
                {record.serverName ?? '—'}
                {record.environment && <EnvBadge env={record.environment} className="ml-2" />}
                {record.serverId && (
                  <span className="ml-2 font-mono text-mono text-muted-foreground">
                    {record.serverId}
                  </span>
                )}
              </Row>
            </dl>
            <AuditFacts record={record} />
            <AuditGatewayLinks record={record} />
            <div className="flex flex-col gap-1">
              <p className="text-label">{t('audit.col.details')}</p>
              <CodeBlock
                value={JSON.stringify(record.details ?? {}, null, 2)}
                copyLabel={t('audit.record.copyDetails')}
              />
            </div>
            <div className="flex flex-col gap-1">
              <p className="text-label">{t('audit.record.hash')}</p>
              <CodeBlock value={record.hash} copyLabel={t('audit.copyHash')} />
              <p className="text-caption text-muted-foreground">{t('audit.record.hashHint')}</p>
            </div>
          </DialogBody>
        </DialogContent>
      )}
    </Dialog>
  );
}
