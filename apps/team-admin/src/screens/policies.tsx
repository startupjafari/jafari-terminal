import { useId, useMemo, useState, type ReactNode } from 'react';
import {
  CircleCheck,
  Hourglass,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type {
  Environment,
  Member,
  Policy,
  PolicyInput,
  Role,
  ServerGroup,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { EnvBadge } from '../components/badges';
import { ChipsInput } from '../components/chips-input';
import { ConfirmDialog } from '../components/confirm-dialog';
import { DataTable, type Column } from '../components/data-table';
import { Field, ToggleRow } from '../components/field';
import { FormDialog } from '../components/form-dialog';
import { BlockLabel, DialogStack, FormSection, PickList } from '../components/infra-bits';
import { DetailsList, FormGrid, StatGrid, Toolbar, ToolbarCount } from '../components/layout';
import { countActive, FilterField, FilterPanel } from '../components/filter-panel';
import { Page, QueryView } from '../components/page';
import { PendingBadge, PendingChangesNotice, usePendingChanges } from '../components/pending';
import { joinList, t, type MessageKey } from '../i18n';
import {
  isCidr,
  policySubjectsText,
  policySummary,
  policyTargetsText,
  TTL_MAX_SECS,
  TTL_MIN_SECS,
  ttlValid,
  type PolicyContext,
} from '../lib/policy-summary';
import {
  DEFAULT_MAX_REQUEST_SECS,
  MAX_REQUEST_SECS,
  MIN_REQUEST_SECS,
  maxRequestSecs,
  maxRequestValid,
} from '../lib/access';
import { formatDuration } from '../lib/format';
import { ENV_PRINCIPAL, ENVIRONMENTS } from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { cn, titleIfTruncated } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { MetricTile } from '../ui/metric-tile';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { ToggleSwitch } from '../ui/toggle-switch';

const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'auditor'];

export function toInput(policy: Policy): PolicyInput {
  return {
    name: policy.name,
    subjects: policy.subjects,
    environments: policy.environments,
    groupIds: policy.groupIds,
    ttlSecs: policy.ttlSecs,
    permitPortForwarding: policy.permitPortForwarding,
    permitAgentForwarding: policy.permitAgentForwarding,
    sourceAddresses: policy.sourceAddresses,
    enabled: policy.enabled,
    requiresApproval: policy.requiresApproval ?? false,
    approverMemberIds: policy.approverMemberIds ?? [],
    maxRequestSecs: policy.maxRequestSecs ?? 0,
  };
}

export const EMPTY_POLICY: PolicyInput = {
  name: '',
  subjects: { memberIds: [], roles: [], idpGroups: [] },
  environments: [],
  groupIds: [],
  ttlSecs: 8 * 3600,
  permitPortForwarding: false,
  permitAgentForwarding: false,
  sourceAddresses: [],
  enabled: true,
  requiresApproval: false,
  approverMemberIds: [],
  maxRequestSecs: 0,
};

type StateFilter = 'all' | 'enabled' | 'disabled' | 'onRequest';
const STATE_FILTERS: readonly StateFilter[] = ['all', 'enabled', 'disabled', 'onRequest'];

export function PoliciesScreen() {
  const api = useApi();
  const query = useQuery(async () => {
    const [policies, members, groups] = await Promise.all([
      api.listPolicies(),
      api.listMembers(),
      api.listGroups(),
    ]);
    return { policies, members, groups };
  }, 'policies');
  const pending = usePendingChanges(['policy.create', 'policy.update']);
  const reloadAll = () => {
    query.reload();
    pending.reload();
  };
  const [editing, setEditing] = useState<Policy | 'new'>();
  const [deleting, setDeleting] = useState<Policy>();
  const [detailsId, setDetailsId] = useState<string>();
  const [search, setSearch] = useState('');
  const [state, setState] = useState<StateFilter>('all');
  const action = useAction();
  const ctx: PolicyContext = useMemo(
    () => ({ members: query.data?.members ?? [], groups: query.data?.groups ?? [] }),
    [query.data],
  );

  const all = query.data?.policies;
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (all ?? []).filter((p) => {
      if (state === 'enabled' && !p.enabled) return false;
      if (state === 'disabled' && p.enabled) return false;
      if (state === 'onRequest' && !p.requiresApproval) return false;
      if (!q) return true;
      const input = toInput(p);
      return [p.name, policySubjectsText(input, ctx), policyTargetsText(input, ctx)].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [all, search, state, ctx]);
  const details = all?.find((p) => p.id === detailsId);
  const enabled = all?.filter((p) => p.enabled) ?? [];

  const columns: Column<Policy>[] = [
    {
      id: 'name',
      header: t('policies.col.name'),
      className: 'w-[32%]',
      sortValue: (p) => p.name,
      cell: (p) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium" onMouseEnter={titleIfTruncated}>
              {p.name}
            </span>
            <PendingBadge changes={pending.data} targetId={p.id} />
          </span>
          <span className="truncate text-xs text-muted-foreground" onMouseEnter={titleIfTruncated}>
            {lifetimeText(p)}
          </span>
        </div>
      ),
    },
    {
      id: 'grants',
      header: t('policies.col.grants'),
      cell: (p) => {
        const input = toInput(p);
        const who = policySubjectsText(input, ctx);
        const what = policyTargetsText(input, ctx);
        return (
          <div className={cn('flex min-w-0 flex-col gap-0.5', !p.enabled && 'opacity-60')}>
            <span
              className={cn('truncate', !who && 'text-warning')}
              onMouseEnter={titleIfTruncated}
            >
              {who ? sentenceCase(who) : t('policies.cell.nobody')}
            </span>
            <span
              className={cn('truncate text-xs', what ? 'text-muted-foreground' : 'text-warning')}
              onMouseEnter={titleIfTruncated}
            >
              {what ? sentenceCase(what) : t('policies.cell.nothing')}
            </span>
          </div>
        );
      },
    },
    {
      id: 'mode',
      header: t('policies.col.mode'),
      className: 'w-36',
      sortValue: (p) => (p.enabled ? (p.requiresApproval ? 1 : 0) : 2),
      cell: (p) => <ModeBadge policy={p} />,
    },
    {
      id: 'enabled',
      header: t('policies.col.enabled'),
      className: 'w-28',
      align: 'center',
      actions: true,
      cell: (p) => (
        <span className="flex w-full justify-center">
          <ToggleSwitch
            checked={p.enabled}
            disabled={action.busy}
            label={t('policies.toggle', { name: p.name })}
            onChange={(next) =>
              void action
                .gated(
                  () => api.updatePolicy(p.id, { ...toInput(p), enabled: next }),
                  next
                    ? t('policies.enabledToast', { name: p.name })
                    : t('policies.disabledToast', { name: p.name }),
                )
                .then((result) => result !== 'failed' && reloadAll())
            }
          />
        </span>
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      className: 'w-28',
      actions: true,
      cell: (p) => (
        <>
          <IconButton
            label={t('policies.edit', { name: p.name })}
            icon={<Pencil />}
            onClick={() => setEditing(p)}
          />
          <IconButton
            label={t('policies.delete.action', { name: p.name })}
            icon={<Trash2 />}
            variant="danger"
            onClick={() => setDeleting(p)}
          />
        </>
      ),
    },
  ];

  const resetFilters = () => {
    setSearch('');
    setState('all');
  };
  const addButton = (
    <Button onClick={() => setEditing('new')}>
      <Plus aria-hidden />
      {t('policies.add')}
    </Button>
  );

  const filters = (
    <FilterPanel
      label={t('filterPanel.title')}
      active={countActive({ state })}
      onReset={() => setState('all')}
    >
      <FilterField label={t('policies.filter.label')}>
        {(id) => (
          <Select value={state} onValueChange={(v) => setState(v as StateFilter)}>
            <SelectTrigger id={id} disabled={!all?.length}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATE_FILTERS.map((f) => (
                <SelectItem key={f} value={f}>
                  {t(`policies.filter.${f}` as MessageKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FilterField>
    </FilterPanel>
  );

  return (
    <Page
      title={t('nav.policies')}
      subtitle={t('policies.subtitle')}
      actions={
        <>
          {filters}
          {addButton}
        </>
      }
    >
      <StatGrid>
        <MetricTile
          icon={ShieldCheck}
          label={t('policies.kpi.total')}
          value={all?.length}
          hint={all ? t('policies.kpi.totalHint', { n: all.length - enabled.length }) : ''}
          loading={query.loading}
        />
        <MetricTile
          icon={CircleCheck}
          tone="success"
          label={t('policies.kpi.standing')}
          value={all ? enabled.filter((p) => !p.requiresApproval).length : undefined}
          hint={t('policies.kpi.standingHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={Hourglass}
          tone="info"
          label={t('policies.kpi.onRequest')}
          value={all ? enabled.filter((p) => p.requiresApproval).length : undefined}
          hint={t('policies.kpi.onRequestHint')}
          loading={query.loading}
        />
        <MetricTile
          icon={TriangleAlert}
          tone="warning"
          label={t('policies.kpi.production')}
          value={
            all ? enabled.filter((p) => p.environments.includes('production')).length : undefined
          }
          hint={t('policies.kpi.productionHint')}
          loading={query.loading}
        />
      </StatGrid>

      <PendingChangesNotice changes={pending.data} />

      <Toolbar
        actions={
          all && (
            <ToolbarCount>
              {t('groups.count', { shown: shown.length, total: all.length })}
            </ToolbarCount>
          )
        }
      >
        <SearchInput
          className="w-80 max-w-full"
          value={search}
          onValueChange={setSearch}
          placeholder={t('policies.search')}
          disabled={!all?.length}
        />
      </Toolbar>

      <QueryView
        query={query}
        skeletonColumns={5}
        isEmpty={(d) => d.policies.length === 0}
        empty={
          <EmptyState
            bordered
            icon={<ShieldCheck />}
            title={t('policies.empty.title')}
            description={t('policies.empty.description')}
            action={addButton}
          />
        }
      >
        {() => (
          <DataTable
            fill
            fixed
            caption={t('nav.policies')}
            columns={columns}
            rows={shown}
            rowKey={(p) => p.id}
            onRowClick={(p) => setDetailsId(p.id)}
            rowLabel={(p) => t('policies.details.open', { name: p.name })}
            empty={<EmptyState kind="filtered" onResetFilter={resetFilters} />}
          />
        )}
      </QueryView>

      <PolicyDetailsSheet
        policy={details}
        ctx={ctx}
        onClose={() => setDetailsId(undefined)}
        onEdit={(p) => {
          setDetailsId(undefined);
          setEditing(p);
        }}
      />
      {editing && query.data && (
        <PolicyDialog
          policy={editing === 'new' ? undefined : editing}
          members={query.data.members}
          groups={query.data.groups}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) reloadAll();
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        title={t('policies.delete.title', { name: deleting?.name ?? '' })}
        confirmLabel={t('common.delete')}
        destructive
        busy={action.busy}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void action
            .run(() => api.deletePolicy(target.id), t('policies.deleted', { name: target.name }))
            .then((ok) => {
              if (ok) {
                setDeleting(undefined);
                query.reload();
              }
            });
        }}
      >
        <p>{t('policies.delete.effect')}</p>
      </ConfirmDialog>
    </Page>
  );
}

/** «Владельцы и группа IdP …»: the lists of `policy-summary` start in lower case. */
function sentenceCase(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/** «Certificate for 8 h» / «Certificate for 30 min · a request for up to 4 h». */
function lifetimeText(policy: Policy): string {
  const ttl = t('policies.cell.ttl', { ttl: formatDuration(policy.ttlSecs) });
  return policy.requiresApproval
    ? `${ttl} · ${t('policies.cell.request', { max: formatDuration(maxRequestSecs(toInput(policy))) })}`
    : ttl;
}

/** How the policy works now: switched off, on request, or a standing grant. */
function ModeBadge({ policy }: { policy: Policy }) {
  if (!policy.enabled) return <Badge variant="secondary">{t('policies.disabled')}</Badge>;
  if (policy.requiresApproval) return <Badge variant="info">{t('policies.onRequest')}</Badge>;
  return <Badge variant="success">{t('policies.standing')}</Badge>;
}

/**
 * One policy in full, in a modal window: the plain-language sentence the editor shows,
 * then every part of it as a pair. The table keeps two lines per cell.
 */
function PolicyDetailsSheet({
  policy,
  ctx,
  onClose,
  onEdit,
}: {
  policy: Policy | undefined;
  ctx: PolicyContext;
  onClose: () => void;
  onEdit: (policy: Policy) => void;
}) {
  return (
    <Dialog open={policy !== undefined} onOpenChange={(open) => !open && onClose()}>
      {policy && (
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle className="min-w-0 break-words">{policy.name}</DialogTitle>
            <DialogDescription asChild>
              <div>
                <ModeBadge policy={policy} />
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-6">
            <PolicyFacts policy={policy} ctx={ctx} />
          </DialogBody>
          <DialogFooter className="grid grid-cols-1">
            <Button onClick={() => onEdit(policy)}>
              <Pencil aria-hidden />
              {t('servers.details.edit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function PolicyFacts({ policy, ctx }: { policy: Policy; ctx: PolicyContext }) {
  const input = toInput(policy);
  const who = policySubjectsText(input, ctx);
  const what = policyTargetsText(input, ctx);
  const approvers = (policy.approverMemberIds ?? []).map(
    (id) => ctx.members.find((m) => m.id === id)?.login ?? id,
  );
  const port = policy.permitPortForwarding;
  const agent = policy.permitAgentForwarding;
  return (
    <>
      <p className="rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm leading-5 text-pretty">
        {policySummary(input, ctx)}
      </p>
      <DetailsList
        layout="rows"
        items={[
          {
            label: t('policies.form.who'),
            value: who ? (
              sentenceCase(who)
            ) : (
              <span className="text-warning">{t('policies.cell.nobody')}</span>
            ),
          },
          {
            label: t('policies.form.what'),
            value: what ? (
              sentenceCase(what)
            ) : (
              <span className="text-warning">{t('policies.cell.nothing')}</span>
            ),
          },
          { label: t('policies.form.ttl'), value: formatDuration(policy.ttlSecs) },
          policy.requiresApproval && {
            label: t('policies.details.maxRequest'),
            value: formatDuration(maxRequestSecs(input)),
          },
          policy.requiresApproval && {
            label: t('policies.details.approvers'),
            value: approvers.length ? joinList(approvers) : t('policies.details.approversAdmins'),
          },
          {
            label: t('policies.form.portForwarding'),
            value: port ? t('policies.details.allowed') : t('policies.details.denied'),
          },
          {
            label: t('policies.form.agentForwarding'),
            value: agent ? t('policies.details.allowed') : t('policies.details.denied'),
          },
          {
            label: t('policies.form.sources'),
            value: policy.sourceAddresses.length ? (
              <span className="font-mono text-mono break-all">
                {policy.sourceAddresses.join(', ')}
              </span>
            ) : (
              t('policies.details.anySource')
            ),
          },
        ]}
      />
    </>
  );
}

function toggle<T>(list: readonly T[], value: T, on: boolean): T[] {
  return on ? [...list.filter((v) => v !== value), value] : list.filter((v) => v !== value);
}

function CheckRow({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-h-9 min-w-0 items-center gap-3">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <label htmlFor={id} className="flex min-w-0 flex-1 items-center gap-2 text-sm leading-5">
        {children}
      </label>
    </div>
  );
}

/** A caption and a column of checkboxes (or any block) under it: one cell of a `FormGrid`. */
function Choice({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <BlockLabel>{label}</BlockLabel>
      {children}
    </div>
  );
}

/** Setting rows of one block in a frame, divided by hairlines. */
function ToggleList({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col divide-y divide-border rounded-xl border border-border px-4">
      {children}
    </div>
  );
}

type TtlUnit = 'minutes' | 'hours';

/**
 * The policy editor answers three questions in order (who, what, how long and
 * with which restrictions) and repeats the answer as one sentence at the
 * bottom, updated on every change.
 */
export function PolicyDialog({
  policy,
  members,
  groups,
  onClose,
}: {
  policy: Policy | undefined;
  members: readonly Member[];
  groups: readonly ServerGroup[];
  onClose: (saved: boolean) => void;
}) {
  const api = useApi();
  const action = useAction({ inlineError: true });
  const [draft, setDraft] = useState<PolicyInput>(policy ? toInput(policy) : EMPTY_POLICY);
  const initialUnit: TtlUnit = draft.ttlSecs % 3600 === 0 ? 'hours' : 'minutes';
  const [ttlUnit, setTtlUnit] = useState<TtlUnit>(initialUnit);
  const [ttlText, setTtlText] = useState(
    String(draft.ttlSecs / (initialUnit === 'hours' ? 3600 : 60)),
  );
  const [memberSearch, setMemberSearch] = useState('');
  const [approverSearch, setApproverSearch] = useState('');
  const [maxHours, setMaxHours] = useState(
    draft.maxRequestSecs ? String(draft.maxRequestSecs / 3600) : '',
  );
  const [tried, setTried] = useState(false);

  const set = (patch: Partial<PolicyInput>) => setDraft((d) => ({ ...d, ...patch }));
  const setSubjects = (patch: Partial<PolicyInput['subjects']>) =>
    setDraft((d) => ({ ...d, subjects: { ...d.subjects, ...patch } }));

  const setTtl = (text: string, unit: TtlUnit) => {
    setTtlText(text);
    setTtlUnit(unit);
    const n = Number(text);
    set({
      ttlSecs:
        text.trim() !== '' && Number.isFinite(n)
          ? Math.round(n * (unit === 'hours' ? 3600 : 60))
          : 0,
    });
  };

  const idpSuggestions = useMemo(
    () => [...new Set(members.flatMap((m) => m.idpGroups))].sort(),
    [members],
  );
  const shownMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    return members.filter(
      (m) =>
        (m.active || draft.subjects.memberIds.includes(m.id)) &&
        (!q || [m.login, m.displayName, m.email].some((v) => v.toLowerCase().includes(q))),
    );
  }, [members, memberSearch, draft.subjects.memberIds]);

  const shownApprovers = useMemo(() => {
    const q = approverSearch.trim().toLowerCase();
    const chosen = draft.approverMemberIds ?? [];
    return members.filter(
      (m) =>
        (m.active || chosen.includes(m.id)) &&
        (!q || [m.login, m.displayName, m.email].some((v) => v.toLowerCase().includes(q))),
    );
  }, [members, approverSearch, draft.approverMemberIds]);

  const setMax = (text: string) => {
    setMaxHours(text);
    const n = Number(text);
    set({
      maxRequestSecs: text.trim() === '' ? 0 : Number.isFinite(n) ? Math.round(n * 3600) : -1,
    });
  };

  const errors = {
    name: draft.name.trim() ? undefined : t('common.required'),
    ttl: ttlValid(draft.ttlSecs) ? undefined : t('policies.form.ttlInvalid'),
    max:
      !draft.requiresApproval || maxRequestValid(draft.maxRequestSecs ?? 0)
        ? undefined
        : t('policies.form.maxInvalid', {
            min: formatDuration(MIN_REQUEST_SECS),
            max: formatDuration(MAX_REQUEST_SECS),
          }),
  };
  const ctx: PolicyContext = { members, groups };
  const summary = policySummary(draft, ctx);
  const grantsProd = draft.environments.includes('production');

  const submit = () => {
    setTried(true);
    if (errors.name || errors.ttl || errors.max) return;
    const input = { ...draft, name: draft.name.trim() };
    // Four-eyes: a policy that reaches production may only be proposed.
    void action
      .gated(
        () => (policy ? api.updatePolicy(policy.id, input) : api.createPolicy(input)),
        t('policies.saved', { name: input.name }),
      )
      .then((result) => result !== 'failed' && onClose(true));
  };

  return (
    <FormDialog
      open
      size="xl"
      onOpenChange={(open) => !open && onClose(false)}
      title={policy ? t('policies.edit', { name: policy.name }) : t('policies.add')}
      description={t('policies.form.description')}
      submitLabel={policy ? t('common.save') : t('policies.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <DialogStack>
        <FormGrid>
          <Field label={t('policies.col.name')} error={tried ? errors.name : undefined}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={draft.name}
                autoFocus
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                onChange={(e) => set({ name: e.target.value })}
              />
            )}
          </Field>
          <Choice label={t('policies.form.state')}>
            <div className="flex h-10 items-center justify-between gap-3 rounded-xl border border-border px-3.5">
              <label htmlFor="policy-enabled" className="min-w-0 truncate text-sm">
                {t('policies.form.enabled')}
              </label>
              <ToggleSwitch
                id="policy-enabled"
                checked={draft.enabled}
                onChange={(enabled) => set({ enabled })}
              />
            </div>
          </Choice>
        </FormGrid>

        <FormSection
          step={1}
          title={t('policies.form.who')}
          description={t('policies.form.whoHint')}
        >
          <FormGrid>
            <div className="flex min-w-0 flex-col gap-4">
              <Choice label={t('policies.form.roles')}>
                <div className="grid grid-cols-2 gap-x-4">
                  {ROLES.map((role) => (
                    <CheckRow
                      key={role}
                      checked={draft.subjects.roles.includes(role)}
                      onChange={(on) =>
                        setSubjects({ roles: toggle(draft.subjects.roles, role, on) })
                      }
                    >
                      {t(`role.${role}` as MessageKey)}
                    </CheckRow>
                  ))}
                </div>
              </Choice>
              <Field label={t('policies.form.idpGroups')} hint={t('policies.form.idpGroupsHint')}>
                {({ id, describedBy }) => (
                  <ChipsInput
                    id={id}
                    describedBy={describedBy}
                    values={draft.subjects.idpGroups}
                    onChange={(idpGroups) => setSubjects({ idpGroups })}
                    suggestions={idpSuggestions}
                    ariaLabel={t('policies.form.idpGroups')}
                    mono={false}
                  />
                )}
              </Field>
            </div>
            <Choice label={t('policies.form.members', { n: draft.subjects.memberIds.length })}>
              <SearchInput value={memberSearch} onValueChange={setMemberSearch} />
              <PickList
                label={t('policies.form.membersLabel')}
                empty={shownMembers.length === 0 && t('ui4.states.filtered.title')}
              >
                {shownMembers.map((m) => (
                  <CheckRow
                    key={m.id}
                    checked={draft.subjects.memberIds.includes(m.id)}
                    onChange={(on) =>
                      setSubjects({ memberIds: toggle(draft.subjects.memberIds, m.id, on) })
                    }
                  >
                    <span className="truncate">{m.displayName}</span>
                    <span className="shrink-0 font-mono text-mono text-muted-foreground">
                      {m.login}
                    </span>
                    {!m.active && <Badge variant="secondary">{t('members.status.inactive')}</Badge>}
                  </CheckRow>
                ))}
              </PickList>
            </Choice>
          </FormGrid>
        </FormSection>

        <FormSection
          step={2}
          title={t('policies.form.what')}
          description={t('policies.form.whatHint')}
        >
          <FormGrid>
            <Choice label={t('policies.form.environments')}>
              {ENVIRONMENTS.map((env: Environment) => (
                <CheckRow
                  key={env}
                  checked={draft.environments.includes(env)}
                  onChange={(on) => set({ environments: toggle(draft.environments, env, on) })}
                >
                  <EnvBadge env={env} />
                  <span className="truncate">{t(`env.${env}` as MessageKey)}</span>
                  <span className="ml-auto shrink-0 font-mono text-mono text-muted-foreground">
                    {ENV_PRINCIPAL[env]}
                  </span>
                </CheckRow>
              ))}
            </Choice>
            <Choice label={t('policies.form.groups')}>
              {groups.length === 0 && (
                <p className="text-xs leading-4 text-muted-foreground">
                  {t('policies.form.noGroups')}
                </p>
              )}
              {groups.map((g) => (
                <CheckRow
                  key={g.id}
                  checked={draft.groupIds.includes(g.id)}
                  onChange={(on) => set({ groupIds: toggle(draft.groupIds, g.id, on) })}
                >
                  <span className="truncate">{g.name}</span>
                  <span className="ml-auto shrink-0 font-mono text-mono text-muted-foreground">
                    {g.principal}
                  </span>
                </CheckRow>
              ))}
            </Choice>
          </FormGrid>
          {grantsProd && (
            <Alert variant="destructive" role="note">
              <TriangleAlert aria-hidden />
              <AlertDescription>{t('policies.form.prodWarning')}</AlertDescription>
            </Alert>
          )}
        </FormSection>

        <FormSection step={3} title={t('policies.form.howLong')}>
          <FormGrid>
            <Field
              label={t('policies.form.ttl')}
              hint={t('policies.form.ttlHint')}
              error={
                tried ||
                draft.ttlSecs > TTL_MAX_SECS ||
                (draft.ttlSecs > 0 && draft.ttlSecs < TTL_MIN_SECS)
                  ? errors.ttl
                  : undefined
              }
            >
              {({ id, describedBy, invalid }) => (
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    id={id}
                    value={ttlText}
                    inputMode="decimal"
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    onChange={(e) => setTtl(e.target.value.replace(/[^\d.]/g, ''), ttlUnit)}
                  />
                  <Select value={ttlUnit} onValueChange={(v) => setTtl(ttlText, v as TtlUnit)}>
                    <SelectTrigger className="w-full" aria-label={t('policies.form.ttlUnit')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="minutes">{t('policies.form.minutes')}</SelectItem>
                      <SelectItem value="hours">{t('policies.form.hours')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </Field>
            <Field label={t('policies.form.sources')} hint={t('policies.form.sourcesHint')}>
              {({ id, describedBy }) => (
                <ChipsInput
                  id={id}
                  describedBy={describedBy}
                  values={draft.sourceAddresses}
                  onChange={(sourceAddresses) => set({ sourceAddresses })}
                  placeholder="10.0.0.0/8"
                  ariaLabel={t('policies.form.sources')}
                  validate={(v) => (isCidr(v) ? undefined : t('policies.form.cidrInvalid'))}
                />
              )}
            </Field>
          </FormGrid>
          <ToggleList>
            <ToggleRow
              htmlFor="policy-port-fwd"
              label={t('policies.form.portForwarding')}
              description={t('policies.form.portForwardingHint')}
              control={
                <ToggleSwitch
                  id="policy-port-fwd"
                  checked={draft.permitPortForwarding}
                  onChange={(permitPortForwarding) => set({ permitPortForwarding })}
                />
              }
            />
            <ToggleRow
              htmlFor="policy-agent-fwd"
              label={t('policies.form.agentForwarding')}
              description={t('policies.form.agentForwardingHint')}
              control={
                <ToggleSwitch
                  id="policy-agent-fwd"
                  checked={draft.permitAgentForwarding}
                  onChange={(permitAgentForwarding) => set({ permitAgentForwarding })}
                />
              }
            />
          </ToggleList>
        </FormSection>

        <FormSection
          step={4}
          title={t('policies.form.approval')}
          description={t('policies.form.approvalHint')}
        >
          <ToggleList>
            <ToggleRow
              htmlFor="policy-approval"
              label={t('policies.form.requiresApproval')}
              description={t('policies.form.requiresApprovalHint')}
              control={
                <ToggleSwitch
                  id="policy-approval"
                  checked={draft.requiresApproval ?? false}
                  onChange={(requiresApproval) => set({ requiresApproval })}
                />
              }
            />
          </ToggleList>
          {draft.requiresApproval && (
            <FormGrid>
              <Field
                label={t('policies.form.maxRequest')}
                hint={t('policies.form.maxRequestHint', {
                  default: formatDuration(DEFAULT_MAX_REQUEST_SECS),
                })}
                error={errors.max}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    value={maxHours}
                    inputMode="decimal"
                    placeholder={String(DEFAULT_MAX_REQUEST_SECS / 3600)}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    onChange={(e) => setMax(e.target.value.replace(/[^\d.]/g, ''))}
                  />
                )}
              </Field>
              <div className="flex min-w-0 flex-col gap-1.5">
                <BlockLabel>
                  {t('policies.form.approvers', { n: (draft.approverMemberIds ?? []).length })}
                </BlockLabel>
                <SearchInput value={approverSearch} onValueChange={setApproverSearch} />
                <PickList
                  label={t('policies.form.approversLabel')}
                  empty={shownApprovers.length === 0 && t('ui4.states.filtered.title')}
                >
                  {shownApprovers.map((m) => (
                    <CheckRow
                      key={m.id}
                      checked={(draft.approverMemberIds ?? []).includes(m.id)}
                      onChange={(on) =>
                        set({ approverMemberIds: toggle(draft.approverMemberIds ?? [], m.id, on) })
                      }
                    >
                      <span className="truncate">{m.displayName}</span>
                      <span className="shrink-0 font-mono text-mono text-muted-foreground">
                        {m.login}
                      </span>
                    </CheckRow>
                  ))}
                </PickList>
                <p className="text-xs leading-4 text-pretty text-muted-foreground">
                  {t('policies.form.approversHint')}
                </p>
              </div>
            </FormGrid>
          )}
        </FormSection>

        <div className="flex shrink-0 flex-col gap-1 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3">
          <p className="text-xs leading-4 text-muted-foreground">{t('policies.form.summary')}</p>
          <p
            aria-live="polite"
            data-testid="policy-summary"
            className="text-sm leading-5 font-medium text-pretty"
          >
            {summary}
          </p>
        </div>
      </DialogStack>
    </FormDialog>
  );
}
