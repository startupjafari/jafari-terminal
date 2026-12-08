import { useState } from 'react';
import type { MetricThreshold, Settings } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';
import { t } from '../../../shared/i18n';
import { Input } from '../../../shared/ui/input';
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
  const changed = Object.keys(settings.monitoring?.thresholds ?? {}).length > 0;
  return (
    <Section
      title={t('perf.th.title')}
      subtitle={t('perf.th.subtitle')}
      actions={
        changed ? (
          <button
            type="button"
            onClick={() =>
              onChange({ intervals: settings.monitoring?.intervals ?? {}, thresholds: {} })
            }
            className="rounded-md px-2 text-sm text-primary hover:underline"
          >
            {t('perf.reset')}
          </button>
        ) : undefined
      }
    >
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
    valid ? null : t('perf.th.invalid'),
    isDefault
      ? null
      : t('perf.byDefault', { v: `${DEFAULT_THRESHOLD.warn} / ${DEFAULT_THRESHOLD.crit}%` }),
  ]
    .filter(Boolean)
    .join(' ');
  const field = (v: string, set: (v: string) => void, name: MessageKey, tone: string) => (
    <label className="flex items-center gap-2 text-sm text-muted-foreground">
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${tone}`} />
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
    <Row label={label} hint={hint || undefined}>
      {field(warn, setWarn, 'perf.th.warn', 'bg-warning dark:bg-chart-4')}
      {field(crit, setCrit, 'perf.th.crit', 'bg-destructive')}
    </Row>
  );
}
