import type { AutoFactCheck, AutoWhen, Danger } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { dangerLabel, factLabel, opLabel } from './labels';
import { formatValue } from './model';

// Automation layout v5 (common): one set of step badges for the editor's step headers,
// the runbook's step list and the launch preview — the same words and colours for
// danger, read-only, sudo, the condition, the result check and «continue on failure».

/** «работает = true»: a fact check in the UI's words. */
export function checkText(c: AutoFactCheck): string {
  return `${factLabel(c.fact)} ${opLabel(c.op)} ${formatValue(c.value) || '—'}`;
}

/** The step's condition spelled out, or `null` for «always». */
export function whenText(when: AutoWhen): string | null {
  if (when.type === 'always') return null;
  if (when.type === 'fact') return t('auto5.common.whenFact', { check: checkText(when.check) });
  return t(`auto.when.${when.type}`);
}

export interface StepBadgesProps {
  /** The command's danger; `safe` shows nothing. */
  danger?: Danger;
  /** A read-only command on the server. */
  readOnly?: boolean;
  /** Runs through sudo. */
  sudo?: boolean;
  /** The condition on the previous step; `always` shows nothing. */
  when?: AutoWhen | null;
  /** The check of the step's own result. */
  expect?: AutoFactCheck | null;
  continueOnFailure?: boolean;
  /**
   * The condition and the check spelled out («если у предыдущего шага …», «ожидать: …»,
   * «Продолжать при ошибке»). Otherwise short words — «условие», «проверка», «не
   * прерывать» — with the full text as their title (a collapsed step's header).
   */
  detailed?: boolean;
  /** Added to every badge but the danger one: e.g. hidden on a narrow step. */
  optionalClassName?: string;
}

/**
 * A step's badges, in a fixed order: danger · read-only · sudo · condition · check ·
 * continue on failure. A fragment: the host lays them out (a header line, a wrapping row).
 */
export function StepBadges({
  danger = 'safe',
  readOnly = false,
  sudo = false,
  when = null,
  expect = null,
  continueOnFailure = false,
  detailed = false,
  optionalClassName,
}: StepBadgesProps) {
  const condition = when ? whenText(when) : null;
  const check = expect ? t('auto5.common.expectCheck', { check: checkText(expect) }) : null;
  const opt = cn('min-w-0 shrink-0', optionalClassName);
  // A long condition truncates inside its badge instead of pushing the row wider.
  const text = (s: string) => <span className="min-w-0 truncate">{s}</span>;
  return (
    <>
      {danger !== 'safe' && (
        <Badge
          data-badge="danger"
          variant={danger === 'destructive' ? 'destructive' : 'warning'}
          className="shrink-0"
        >
          {dangerLabel(danger)}
        </Badge>
      )}
      {readOnly && (
        <Badge data-badge="read" variant="secondary" className={opt}>
          {t('auto.read')}
        </Badge>
      )}
      {sudo && (
        <Badge data-badge="sudo" variant="secondary" className={opt} title={t('auto.stepSudo')}>
          {t('auto5.common.badge.sudo')}
        </Badge>
      )}
      {condition && (
        <Badge
          data-badge="when"
          variant="info"
          className={cn(opt, detailed && 'max-w-full shrink')}
          title={condition}
        >
          {text(detailed ? condition : t('auto5.common.badge.when'))}
        </Badge>
      )}
      {check && (
        <Badge
          data-badge="expect"
          variant="info"
          className={cn(opt, detailed && 'max-w-full shrink')}
          title={check}
        >
          {text(detailed ? check : t('auto5.common.badge.expect'))}
        </Badge>
      )}
      {continueOnFailure && (
        <Badge
          data-badge="continue"
          variant="outline"
          className={opt}
          title={t('auto.continueOnFailure')}
        >
          {detailed ? t('auto.continueOnFailure') : t('auto5.common.badge.continue')}
        </Badge>
      )}
    </>
  );
}
