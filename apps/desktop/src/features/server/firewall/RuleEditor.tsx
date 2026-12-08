import { useState } from 'react';
import { ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import type {
  ChangeReview,
  FirewallBackend,
  FirewallChange,
  FirewallRule,
  FirewallRules,
  RuleAction,
  RuleSpec,
  SshContext,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ErrorState } from '../../../shared/ui/error-state';
import { LoadingState } from '../../../shared/ui/loading-state';
import { firewallApi } from './api';
import {
  cleanSpec,
  describeRule,
  REASON_KEY,
  specProblem,
  sshWarning,
  VERDICT_KEY,
  WINDOWS,
} from './model';

/** What the dialog is about. */
export type EditorTarget =
  | { kind: 'add'; spec: RuleSpec }
  | { kind: 'replace'; ruleId: string; spec: RuleSpec }
  | { kind: 'delete'; ruleId: string; raw: string; rule?: FirewallRule }
  | { kind: 'toggle'; enabled: boolean };

function changeOf(target: EditorTarget, spec: RuleSpec): FirewallChange {
  switch (target.kind) {
    case 'add':
      return { kind: 'add', spec: cleanSpec(spec) };
    case 'replace':
      return { kind: 'replace', ruleId: target.ruleId, spec: cleanSpec(spec) };
    case 'delete':
      return { kind: 'delete', ruleId: target.ruleId };
    case 'toggle':
      return { kind: 'setEnabled', enabled: target.enabled };
  }
}

/**
 * Add, edit, delete or toggle — always in two steps: the form, then the
 * review (the SSH risk the core computed and the exact commands), then
 * «Применить с откатом» with the rollback window. A change the core says
 * would cut SSH cannot be applied.
 */
export function RuleEditor({
  sessionId,
  backend,
  rules,
  target,
  sudo,
  ssh,
  onClose,
  onApply,
}: {
  sessionId: string;
  backend: FirewallBackend;
  rules: FirewallRules;
  target: EditorTarget;
  sudo: SudoChoice;
  /** The current SSH connection, for the local warning before the core's review. */
  ssh?: SshContext;
  onClose: () => void;
  /** Runs the change (through the engine's confirmation); resolves when done. */
  onApply: (change: FirewallChange, seconds: number) => Promise<void>;
}) {
  const hasForm = target.kind === 'add' || target.kind === 'replace';
  const [spec, setSpec] = useState<RuleSpec>(hasForm ? target.spec : ({} as RuleSpec));
  const [review, setReview] = useState<ChangeReview | null>(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number>(60);
  const set = <K extends keyof RuleSpec>(k: K, v: RuleSpec[K]) => {
    setSpec((s) => ({ ...s, [k]: v }));
    setError(null);
  };

  const check = async () => {
    if (hasForm) {
      const p = specProblem(cleanSpec(spec), backend);
      if (p) {
        setError(t(p));
        return;
      }
    }
    setChecking(true);
    setError(null);
    try {
      setReview(await firewallApi.review(sessionId, backend, changeOf(target, spec), sudo));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setChecking(false);
    }
  };

  const apply = async () => {
    setApplying(true);
    setError(null);
    try {
      await onApply(changeOf(target, spec), seconds);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setApplying(false);
    }
  };

  const title =
    target.kind === 'add'
      ? t('fw.editor.addTitle')
      : target.kind === 'replace'
        ? t('fw.editor.editTitle')
        : target.kind === 'delete'
          ? t('fw.editor.deleteTitle')
          : t('fw.editor.toggleTitle');
  const blocked = review?.risk.level === 'block';
  // A local hint before (and beside) the core's verdict; the core stays the authority.
  const localWarning: MessageKey | null = ssh
    ? sshWarning(
        hasForm
          ? { kind: 'spec', spec: cleanSpec(spec) }
          : target.kind === 'delete'
            ? { kind: 'delete', rule: target.rule }
            : { kind: 'toggle', enabled: target.kind === 'toggle' && target.enabled },
        rules,
        ssh,
      )
    : null;
  const preview =
    hasForm && !review
      ? describeRule(
          {
            ...cleanSpec(spec),
            actionDetail: null,
            destination: cleanSpec(spec).destination,
            establishedOnly: false,
          },
          t,
        )
      : null;

  return (
    <Dialog
      open
      width={620}
      title={title}
      description={target.kind === 'delete' ? target.raw : undefined}
      onClose={onClose}
      footer={
        review ? (
          <DialogActions
            primary={{
              label: t('fw.editor.apply'),
              onClick: () => void apply(),
              disabled: blocked || applying,
              busy: applying,
              destructive: review.risk.level !== 'none' || localWarning !== null,
            }}
            cancel={
              hasForm ? { label: t('fw.editor.back'), onClick: () => setReview(null) } : onClose
            }
          />
        ) : (
          <DialogActions
            primary={{
              label: t('fw.editor.review'),
              onClick: () => void check(),
              busy: checking,
              disabled: checking,
            }}
            cancel={onClose}
          />
        )
      }
    >
      {localWarning && <SshWarning text={t(localWarning, sshVars(ssh))} />}
      {!review && hasForm && <SpecForm backend={backend} rules={rules} spec={spec} set={set} />}
      {preview && (
        <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-body">
          <span className="text-muted-foreground">{t('ui3.security.fw.preview')}: </span>
          {preview}
        </p>
      )}
      {!review && !hasForm && checking && (
        <LoadingState variant="inline" label={t('fw.editor.checking')} />
      )}
      {review && (
        <Review review={review} backend={backend} seconds={seconds} setSeconds={setSeconds} />
      )}
      {error && (
        <ErrorState
          variant="inline"
          title={t('ui3.security.fw.checkFailed')}
          message={error}
          className="mt-2"
        />
      )}
    </Dialog>
  );
}

function SpecForm({
  backend,
  rules,
  spec,
  set,
}: {
  backend: FirewallBackend;
  rules: FirewallRules;
  spec: RuleSpec;
  set: <K extends keyof RuleSpec>(k: K, v: RuleSpec[K]) => void;
}) {
  const actions: RuleAction[] = ['allow', 'deny', 'reject'];
  if (backend === 'ufw') actions.push('limit');
  const zoneMode = backend === 'firewalld';
  const targets = rules.targets.filter((x) => zoneMode || x.direction === spec.direction);
  const actionLabel = (a: RuleAction) =>
    t(
      a === 'allow'
        ? 'fw.act.allow'
        : a === 'deny'
          ? 'fw.act.deny'
          : a === 'reject'
            ? 'fw.act.reject'
            : 'fw.act.limit',
    );
  return (
    <div className="grid grid-cols-6 gap-x-3 gap-y-3">
      <Field className="col-span-2" label={t('fw.editor.direction')}>
        {(id) => (
          <Choice
            id={id}
            value={spec.direction === 'out' ? 'out' : 'in'}
            disabled={zoneMode}
            onChange={(v) => {
              set('direction', v);
              if (backend === 'iptables' || backend === 'nftables')
                set('target', rules.targets.find((x) => x.direction === v)?.id ?? null);
            }}
            options={[
              { value: 'in', label: t('fw.dir.in') },
              { value: 'out', label: t('fw.dir.out') },
            ]}
          />
        )}
      </Field>
      <Field className="col-span-2" label={t('fw.editor.action')}>
        {(id) => (
          <Choice
            id={id}
            value={spec.action}
            onChange={(v) => set('action', v)}
            options={actions.map((a) => ({ value: a, label: actionLabel(a) }))}
          />
        )}
      </Field>
      <Field className="col-span-2" label={t('fw.editor.protocol')}>
        {(id) => (
          <Choice
            id={id}
            value={spec.protocol ?? ''}
            onChange={(v) => set('protocol', v || null)}
            options={[
              { value: 'tcp', label: 'TCP' },
              { value: 'udp', label: 'UDP' },
              { value: '', label: t('fw.any') },
            ]}
          />
        )}
      </Field>
      <Field className="col-span-2" label={t('fw.editor.ports')} hint={t('fw.editor.portsHint')}>
        {(id) => (
          <TextInput
            id={id}
            className="font-mono"
            value={spec.ports ?? ''}
            onChange={(e) => set('ports', e.target.value)}
          />
        )}
      </Field>
      <Field className="col-span-2" label={t('fw.editor.source')} hint={t('fw.editor.addrHint')}>
        {(id) => (
          <TextInput
            id={id}
            className="font-mono"
            value={spec.source ?? ''}
            onChange={(e) => set('source', e.target.value)}
          />
        )}
      </Field>
      <Field className="col-span-2" label={t('fw.editor.destination')}>
        {(id) => (
          <TextInput
            id={id}
            className="font-mono"
            value={spec.destination ?? ''}
            onChange={(e) => set('destination', e.target.value)}
          />
        )}
      </Field>
      {!zoneMode && (
        <Field className="col-span-2" label={t('fw.editor.interface')}>
          {(id) => (
            <TextInput
              id={id}
              className="font-mono"
              value={spec.interface ?? ''}
              onChange={(e) => set('interface', e.target.value)}
            />
          )}
        </Field>
      )}
      {backend !== 'ufw' && (
        <Field
          className="col-span-2"
          label={zoneMode ? t('fw.editor.zone') : t('fw.editor.target')}
        >
          {(id) => (
            <Choice
              id={id}
              value={spec.target ?? ''}
              onChange={(v) => set('target', v || null)}
              options={targets.map((x) => ({ value: x.id, label: x.label }))}
            />
          )}
        </Field>
      )}
      {!zoneMode && (
        <Field
          className="col-span-2"
          label={t('fw.editor.position')}
          hint={t('fw.editor.positionHint')}
        >
          {(id) => (
            <TextInput
              id={id}
              type="number"
              min={1}
              value={spec.position ?? ''}
              onChange={(e) => {
                const n = Number(e.target.value);
                set('position', e.target.value && n >= 1 ? Math.floor(n) : null);
              }}
            />
          )}
        </Field>
      )}
      {!zoneMode && (
        <Field className="col-span-6" label={t('fw.editor.comment')}>
          {(id) => (
            <TextInput
              id={id}
              maxLength={64}
              value={spec.comment ?? ''}
              onChange={(e) => set('comment', e.target.value)}
            />
          )}
        </Field>
      )}
    </div>
  );
}

function Review({
  review,
  backend,
  seconds,
  setSeconds,
}: {
  review: ChangeReview;
  backend: FirewallBackend;
  seconds: number;
  setSeconds: (n: number) => void;
}) {
  const { risk } = review;
  const Icon =
    risk.level === 'none' ? ShieldCheck : risk.level === 'warning' ? TriangleAlert : ShieldAlert;
  return (
    <div className="flex flex-col gap-3">
      <div
        role={risk.level === 'none' ? 'status' : 'alert'}
        aria-label={t('ui3.security.fw.sshRisk')}
        className={cn(
          'flex gap-2 rounded-lg border p-3 text-body',
          risk.level === 'none' && 'border-success/30 bg-success/10',
          risk.level === 'warning' && 'border-warning/60 bg-warning/15',
          risk.level === 'block' && 'border-destructive/60 bg-destructive/10 text-destructive',
        )}
      >
        <Icon className="mt-0.5 size-(--icon-lg) shrink-0" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-heading">
            {t(
              risk.level === 'none'
                ? 'fw.risk.none'
                : risk.level === 'warning'
                  ? 'fw.risk.warning'
                  : 'fw.risk.block',
            )}
          </p>
          {risk.level === 'block' && <p className="text-body">{t('fw.risk.blockHint')}</p>}
          {risk.reasons.length > 0 && (
            <ul className="list-disc pl-4 text-caption">
              {risk.reasons.map((r) => (
                <li key={r}>{t(REASON_KEY[r])}</li>
              ))}
            </ul>
          )}
          <p className="text-body font-medium">
            {t('fw.verdict', {
              before: t(VERDICT_KEY[risk.before]),
              after: t(VERDICT_KEY[risk.after]),
            })}
            {review.ssh.clientIp && review.ssh.serverPort
              ? ` · ${t('fw.sshFrom', { client: review.ssh.clientIp, port: review.ssh.serverPort })}`
              : ''}
          </p>
        </div>
      </div>
      <div>
        <p className="text-label">{t('fw.editor.commands')}</p>
        <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap select-text">
          {review.commands.join('\n')}
        </pre>
      </div>
      <div>
        <p className="text-label">{t('fw.editor.rollbackCommands')}</p>
        {backend === 'firewalld' && review.rollback.length > 0 ? (
          <pre className="mt-1 max-h-32 overflow-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre-wrap select-text">
            {review.rollback.join('\n')}
          </pre>
        ) : (
          <p className="text-caption text-muted-foreground">{t('fw.editor.rollbackSnapshot')}</p>
        )}
      </div>
      <Field label={t('fw.editor.window')}>
        {(id) => (
          <Choice
            id={id}
            value={String(seconds)}
            onChange={(v) => setSeconds(Number(v))}
            options={WINDOWS.map((n) => ({
              value: String(n),
              label: t('fw.editor.seconds', { n }),
            }))}
            className="w-40"
          />
        )}
      </Field>
      <p className="text-caption text-muted-foreground">
        {t('ui3.security.fw.rollbackNote', { n: seconds })}
      </p>
    </div>
  );
}

function sshVars(ssh: SshContext | undefined): Record<string, string | number> {
  return { client: ssh?.clientIp ?? '—', port: ssh?.serverPort ?? '—' };
}

/** The editor's own SSH warning: big, first in the dialog, before any field. */
function SshWarning({ text }: { text: string }) {
  return (
    <div
      role="alert"
      className="mb-3 flex gap-2 rounded-lg border border-destructive/60 bg-destructive/10 p-3 text-body text-destructive"
    >
      <ShieldAlert className="mt-0.5 size-(--icon-lg) shrink-0" aria-hidden />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-heading">{t('ui3.security.fw.warn.title')}</p>
        <p className="text-foreground">{text}</p>
      </div>
    </div>
  );
}
