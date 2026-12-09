import { useEffect, useState } from 'react';
import type { AutoValue } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Choice } from '../../components/Choice';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { toIpcError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { codeLabel, commandLabel, fieldLabel } from './labels';
import { emptyInput, formatValue, stepFromDraft, toInput, withStep, type StepDraft } from './model';
import { useStepOffer } from './offer';
import { useAutomation } from './store';

const NEW = '__new__';

/**
 * Saves a module action as a runbook step: into a new runbook or at the end
 * of an existing one (ADR-0032). The step keeps the action's typed fields;
 * the user can turn them into parameters in the editor afterwards.
 */
export default function SaveStepDialog() {
  const draft = useStepOffer((s) => s.draft);
  const close = useStepOffer((s) => s.close);
  if (!draft) return null;
  return <SaveStep key={JSON.stringify(draft)} draft={draft} onClose={close} />;
}

function SaveStep({ draft, onClose }: { draft: StepDraft; onClose: () => void }) {
  const { catalog, runbooks, loaded, load, save } = useAutomation();
  const [target, setTarget] = useState<string>(NEW);
  const [name, setName] = useState('');
  const [sudo, setSudo] = useState(draft.sudo);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  const fields = Object.entries(draft.fields) as [string, AutoValue][];
  const isNew = target === NEW;
  const canSave = isNew ? name.trim().length > 0 : runbooks.some((r) => r.id === target);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const step = stepFromDraft({ ...draft, sudo });
    try {
      const existing = runbooks.find((r) => r.id === target);
      const rb = existing
        ? await save(existing.id, withStep(toInput(existing), step))
        : await save(null, withStep({ ...emptyInput(), name: name.trim() }, step));
      onClose();
      toast.success(t('auto.stepSaved', { name: rb.name }));
    } catch (e) {
      const err = toIpcError(e);
      setError(codeLabel(err.code) ?? err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      width={520}
      title={t('auto.saveStepTitle')}
      onClose={onClose}
      // Actions in the footer, the same height and order as every dialog.
      footer={
        <DialogActions
          primary={{
            label: t('auto.save'),
            disabled: !canSave,
            busy,
            onClick: () => void submit(),
          }}
          cancel={onClose}
          extra={
            <Button
              variant="ghost"
              onClick={() => {
                onClose();
                useUi.getState().setView('automation');
              }}
            >
              {t('auto.openPage')}
            </Button>
          }
        />
      }
    >
      <div className="flex flex-col gap-3">
        <div className="rounded-md border border-border px-3 py-2">
          <div className="font-medium">{commandLabel(draft.command, catalog)}</div>
          {fields.length > 0 && (
            <div className="text-caption text-muted-foreground">
              {fields.map(([k, v]) => `${fieldLabel(k)}: ${formatValue(v)}`).join(' · ')}
            </div>
          )}
        </div>
        <Field label={t('auto.saveInto')}>
          {(id) => (
            <Choice<string>
              id={id}
              value={target}
              onChange={setTarget}
              options={[
                { value: NEW, label: t('auto.newRunbook') },
                ...runbooks.map((r) => ({ value: r.id, label: r.name })),
              ]}
            />
          )}
        </Field>
        {isNew && (
          <Field label={t('auto.name')} error={error}>
            {(id) => (
              <TextInput
                id={id}
                value={name}
                maxLength={120}
                autoFocus
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
        )}
        {!isNew && error && <p className="text-caption text-destructive">{error}</p>}
        <div className="flex items-center gap-2">
          <ToggleSwitch checked={sudo} onChange={setSudo} id="auto-save-step-sudo" />
          <label htmlFor="auto-save-step-sudo">{t('auto.stepSudo')}</label>
        </div>
        <p className="text-caption text-muted-foreground">{t('auto.saveStepHint')}</p>
      </div>
    </Dialog>
  );
}
