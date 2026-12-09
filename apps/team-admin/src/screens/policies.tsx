import { useId, useMemo, useState } from 'react';
import { Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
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
import { Page, QueryView } from '../components/page';
import { PendingBadge, PendingChangesNotice, usePendingChanges } from '../components/pending';
import { t, type MessageKey } from '../i18n';
import {
  isCidr,
  policySummary,
  TTL_MAX_SECS,
  TTL_MIN_SECS,
  ttlValid,
  type PolicyContext,
} from '../lib/policy-summary';
import {
  DEFAULT_MAX_REQUEST_SECS,
  MAX_REQUEST_SECS,
  MIN_REQUEST_SECS,
  maxRequestValid,
} from '../lib/access';
import { formatDuration } from '../lib/format';
import { ENV_PRINCIPAL, ENVIRONMENTS } from '../lib/principals';
import { useAction } from '../lib/use-action';
import { useQuery } from '../lib/use-query';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { EmptyState } from '../ui/empty-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { SearchInput } from '../ui/search-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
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
  const action = useAction();
  const ctx: PolicyContext = {
    members: query.data?.members ?? [],
    groups: query.data?.groups ?? [],
  };

  const columns: Column<Policy>[] = [
    {
      id: 'name',
      header: t('policies.col.name'),
      className: 'w-64',
      cell: (p) => (
        <div className="flex flex-col items-start gap-1">
          <span className="font-medium">{p.name}</span>
          {!p.enabled && <Badge variant="secondary">{t('policies.disabled')}</Badge>}
          {p.requiresApproval && <Badge variant="info">{t('policies.onRequest')}</Badge>}
          <PendingBadge changes={pending.data} targetId={p.id} />
        </div>
      ),
    },
    {
      id: 'summary',
      header: t('policies.col.summary'),
      cell: (p) => (
        <p className={p.enabled ? 'text-body' : 'text-body text-muted-foreground'}>
          {policySummary(toInput(p), ctx)}
        </p>
      ),
    },
    {
      id: 'enabled',
      header: t('policies.col.enabled'),
      cell: (p) => (
        <ToggleSwitch
          checked={p.enabled}
          disabled={action.busy}
          label={t('policies.toggle', { name: p.name })}
          onChange={(enabled) =>
            void action
              .gated(
                () => api.updatePolicy(p.id, { ...toInput(p), enabled }),
                enabled
                  ? t('policies.enabledToast', { name: p.name })
                  : t('policies.disabledToast', { name: p.name }),
              )
              .then((result) => result !== 'failed' && reloadAll())
          }
        />
      ),
    },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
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

  return (
    <Page
      title={t('nav.policies')}
      subtitle={t('policies.subtitle')}
      actions={
        <Button onClick={() => setEditing('new')}>
          <Plus aria-hidden />
          {t('policies.add')}
        </Button>
      }
    >
      <PendingChangesNotice changes={pending.data} />
      <QueryView
        query={query}
        isEmpty={(d) => d.policies.length === 0}
        empty={
          <EmptyState
            bordered
            fill={false}
            icon={<ShieldCheck />}
            title={t('policies.empty.title')}
            description={t('policies.empty.description')}
            action={<Button onClick={() => setEditing('new')}>{t('policies.add')}</Button>}
          />
        }
      >
        {(d) => (
          <DataTable
            caption={t('nav.policies')}
            columns={columns}
            rows={d.policies}
            rowKey={(p) => p.id}
          />
        )}
      </QueryView>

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
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-h-(--h-xs) items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <label htmlFor={id} className="flex min-w-0 items-center gap-2 text-body">
        {children}
      </label>
    </div>
  );
}

function Block({
  step,
  title,
  hint,
  children,
}: {
  step: string;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
      <legend className="px-1 text-label">
        <span className="text-muted-foreground">{step}</span> {title}
      </legend>
      {hint && <p className="text-caption text-muted-foreground">{hint}</p>}
      {children}
    </fieldset>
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
      wide
      onOpenChange={(open) => !open && onClose(false)}
      title={policy ? t('policies.edit', { name: policy.name }) : t('policies.add')}
      description={t('policies.form.description')}
      submitLabel={policy ? t('common.save') : t('policies.form.create')}
      busy={action.busy}
      error={action.error}
      onSubmit={submit}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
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
        <div className="pt-6">
          <ToggleRow
            htmlFor="policy-enabled"
            label={t('policies.form.enabled')}
            control={
              <ToggleSwitch
                id="policy-enabled"
                checked={draft.enabled}
                onChange={(enabled) => set({ enabled })}
              />
            }
          />
        </div>
      </div>

      <Block step="1." title={t('policies.form.who')} hint={t('policies.form.whoHint')}>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <p className="text-caption text-muted-foreground">{t('policies.form.roles')}</p>
            {ROLES.map((role) => (
              <CheckRow
                key={role}
                checked={draft.subjects.roles.includes(role)}
                onChange={(on) => setSubjects({ roles: toggle(draft.subjects.roles, role, on) })}
              >
                {t(`role.${role}` as MessageKey)}
              </CheckRow>
            ))}
            <Field
              label={t('policies.form.idpGroups')}
              hint={t('policies.form.idpGroupsHint')}
              className="mt-2"
            >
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
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-caption text-muted-foreground">
              {t('policies.form.members', { n: draft.subjects.memberIds.length })}
            </p>
            <SearchInput value={memberSearch} onValueChange={setMemberSearch} />
            <div
              role="group"
              aria-label={t('policies.form.membersLabel')}
              className="flex max-h-40 flex-col overflow-y-auto rounded-lg border border-border px-2 py-1"
            >
              {shownMembers.length === 0 && (
                <p className="py-1 text-caption text-muted-foreground">
                  {t('ui4.states.filtered.title')}
                </p>
              )}
              {shownMembers.map((m) => (
                <CheckRow
                  key={m.id}
                  checked={draft.subjects.memberIds.includes(m.id)}
                  onChange={(on) =>
                    setSubjects({ memberIds: toggle(draft.subjects.memberIds, m.id, on) })
                  }
                >
                  <span className="truncate">{m.displayName}</span>
                  <span className="font-mono text-mono text-muted-foreground">{m.login}</span>
                  {!m.active && <Badge variant="secondary">{t('members.status.inactive')}</Badge>}
                </CheckRow>
              ))}
            </div>
          </div>
        </div>
      </Block>

      <Block step="2." title={t('policies.form.what')} hint={t('policies.form.whatHint')}>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <p className="text-caption text-muted-foreground">{t('policies.form.environments')}</p>
            {ENVIRONMENTS.map((env: Environment) => (
              <CheckRow
                key={env}
                checked={draft.environments.includes(env)}
                onChange={(on) => set({ environments: toggle(draft.environments, env, on) })}
              >
                <EnvBadge env={env} />
                {t(`env.${env}` as MessageKey)}
                <span className="font-mono text-mono text-muted-foreground">
                  {ENV_PRINCIPAL[env]}
                </span>
              </CheckRow>
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-caption text-muted-foreground">{t('policies.form.groups')}</p>
            {groups.length === 0 && (
              <p className="text-caption text-muted-foreground">{t('policies.form.noGroups')}</p>
            )}
            {groups.map((g) => (
              <CheckRow
                key={g.id}
                checked={draft.groupIds.includes(g.id)}
                onChange={(on) => set({ groupIds: toggle(draft.groupIds, g.id, on) })}
              >
                {g.name}
                <span className="font-mono text-mono text-muted-foreground">{g.principal}</span>
              </CheckRow>
            ))}
          </div>
        </div>
        {grantsProd && (
          <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-caption">
            {t('policies.form.prodWarning')}
          </p>
        )}
      </Block>

      <Block step="3." title={t('policies.form.howLong')}>
        <div className="grid grid-cols-2 gap-3">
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
              <div className="flex gap-2">
                <Input
                  id={id}
                  value={ttlText}
                  inputMode="decimal"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  className="w-24"
                  onChange={(e) => setTtl(e.target.value.replace(/[^\d.]/g, ''), ttlUnit)}
                />
                <Select value={ttlUnit} onValueChange={(v) => setTtl(ttlText, v as TtlUnit)}>
                  <SelectTrigger className="w-32" aria-label={t('policies.form.ttlUnit')}>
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
        </div>
        <div className="grid grid-cols-2 gap-x-3">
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
        </div>
      </Block>

      <Block step="4." title={t('policies.form.approval')} hint={t('policies.form.approvalHint')}>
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
        {draft.requiresApproval && (
          <div className="grid grid-cols-2 gap-3">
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
                  className="w-32"
                  onChange={(e) => setMax(e.target.value.replace(/[^\d.]/g, ''))}
                />
              )}
            </Field>
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-caption text-muted-foreground">
                {t('policies.form.approvers', { n: (draft.approverMemberIds ?? []).length })}
              </p>
              <SearchInput value={approverSearch} onValueChange={setApproverSearch} />
              <div
                role="group"
                aria-label={t('policies.form.approversLabel')}
                className="flex max-h-40 flex-col overflow-y-auto rounded-lg border border-border px-2 py-1"
              >
                {shownApprovers.length === 0 && (
                  <p className="py-1 text-caption text-muted-foreground">
                    {t('ui4.states.filtered.title')}
                  </p>
                )}
                {shownApprovers.map((m) => (
                  <CheckRow
                    key={m.id}
                    checked={(draft.approverMemberIds ?? []).includes(m.id)}
                    onChange={(on) =>
                      set({ approverMemberIds: toggle(draft.approverMemberIds ?? [], m.id, on) })
                    }
                  >
                    <span className="truncate">{m.displayName}</span>
                    <span className="font-mono text-mono text-muted-foreground">{m.login}</span>
                  </CheckRow>
                ))}
              </div>
              <p className="text-caption text-muted-foreground">
                {t('policies.form.approversHint')}
              </p>
            </div>
          </div>
        )}
      </Block>

      <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
        <p className="text-caption text-muted-foreground">{t('policies.form.summary')}</p>
        <p aria-live="polite" data-testid="policy-summary" className="text-body font-medium">
          {summary}
        </p>
      </div>
    </FormDialog>
  );
}
