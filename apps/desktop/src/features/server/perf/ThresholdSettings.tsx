import { useState } from 'react';
import type { MetricThreshold, Settings } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';
import { t } from '../../../shared/i18n';
import { Input } from '../../../shared/ui/input';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { Row, Section } from '../../settings/SettingsView';
import {
  DEFAULT_THRESHOLD,
  THRESHOLD_IDS,
  thresholdsOf,
  validThreshold,
  withThreshold,
  type ThresholdId,
} from '../../metrics/thresholds';

const LABEL: Record<ThresholdId, MessageKey> = {
  cpu: 'perf.th.cpu',
  ram: 'perf.th.ram',
  disk: 'perf.th.disk',
  load: 'perf.th.load',
};

/**
 * Settings → Мониторинг → Пороги нагрузки: where the status bar's CPU, RAM,
 * Disk and Load turn amber and red. Each pair is saved when both numbers make
 * sense (1 ≤ warn < crit ≤ 100), on leaving the field or Enter; the defaults
 * (70 / 90) are not stored.
 */
export function ThresholdSettings({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (monitoring: Settings['monitoring']) => void;
}) {
  const current = thresholdsOf(settings.monitoring?.thresholds);
  return (
    <Section title={t('perf.th.title')} subtitle={t('perf.th.subtitle')}>
      {THRESHOLD_IDS.map((id) => (
        <ThresholdRow
          // Saved elsewhere (reset, another window): the fields start over from it.
          key={`${id}:${current[id].warn}:${current[id].crit}`}
          id={id}
          value={current[id]}
          onCommit={(v) => onChange(withThreshold(settings, id, v))}
        />
      ))}
    </Section>
  );
}

function ThresholdRow({
  id,
  value,
  onCommit,
}: {
  id: ThresholdId;
  value: MetricThreshold;
  onCommit: (value: MetricThreshold) => void;
}) {
  const [warn, setWarn] = useState(String(value.warn));
  const [crit, setCrit] = useState(String(value.crit));
  const draft = { warn: Number(warn), crit: Number(crit) };
  const valid = validThreshold(draft);
  const commit = () => {
    if (valid && (draft.warn !== value.warn || draft.crit !== value.crit)) onCommit(draft);
  };
  const isDefault = value.warn === DEFAULT_THRESHOLD.warn && value.crit === DEFAULT_THRESHOLD.crit;
  const label = t(LABEL[id]);
  const hint = [
    id === 'load' ? t('perf.th.loadHint') : null,
    isDefault
      ? null
      : t('perf.byDefault', { v: `${DEFAULT_THRESHOLD.warn} / ${DEFAULT_THRESHOLD.crit}%` }),
  ]
    .filter(Boolean)
    .join(' ');
  const field = (v: string, set: (v: string) => void, name: MessageKey, status: Status) => (
    <label className="flex items-center gap-2 text-body text-muted-foreground">
      <StatusIndicator status={status} className="shrink-0" />
      <span className="whitespace-nowrap">{t(name)}</span>
      <Input
        size="md"
        type="number"
        inputMode="numeric"
        min={1}
        max={100}
        step={1}
        aria-label={`${label}: ${t(name)}`}
        aria-invalid={!valid || undefined}
        value={v}
        onChange={(e) => set(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        className="w-18 text-right tabular-nums"
      />
    </label>
  );
  return (
    <Row
      id={`threshold:${id}`}
      label={label}
      hint={
        hint || !valid ? (
          <>
            {hint}
            {!valid && (
              // Said at once, beside the fields; nothing is saved until it is right.
              <span role="alert" className="block text-destructive">
                {t('perf.th.invalid')}
              </span>
            )}
          </>
        ) : undefined
      }
    >
      {field(warn, setWarn, 'perf.th.warn', 'warning')}
      {field(crit, setCrit, 'perf.th.crit', 'error')}
    </Row>
  );
}
