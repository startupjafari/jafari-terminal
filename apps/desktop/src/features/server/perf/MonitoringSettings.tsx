import type { Settings } from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { Choice } from '../../../components/Choice';
import { CONTROL_WIDTH } from '../../settings/controls';
import { Row, Section } from '../../settings/SettingsView';
import { intervalSecs, MONITORS, withInterval, type MonitorDef } from './intervals';
import { ThresholdSettings } from './ThresholdSettings';

/** «5 с», «1 мин». */
export function secsLabel(secs: number): string {
  return secs % 60 === 0 ? t('perf.mins', { n: secs / 60 }) : t('perf.secs', { n: secs });
}

function choices(def: MonitorDef, current: number): number[] {
  return [...new Set([...def.choices, current])].sort((a, b) => a - b);
}

/**
 * Settings → Мониторинг (ТЗ §29 «настраиваемые интервалы мониторинга»):
 * how often each server monitor asks the server. Every monitor runs only
 * while its view is shown and the window can be seen. Below, the status bar's
 * load thresholds (`ThresholdSettings`). Every interval is one list of the
 * same width, whatever number of choices it has; the pane's «Сбросить
 * раздел» puts both groups back.
 */
export function MonitoringSettings({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (monitoring: Settings['monitoring']) => void;
}) {
  return (
    <>
      <Section title={t('perf.title')} subtitle={t('perf.subtitle')}>
        {MONITORS.map((def) => {
          const current = intervalSecs(def.id, settings);
          return (
            <Row
              key={def.id}
              id={`interval:${def.id}`}
              label={t(def.label)}
              hint={`${t(def.hint)} ${t('perf.byDefault', { v: secsLabel(def.defaultSecs) })}`}
            >
              <Choice
                label={t(def.label)}
                className={CONTROL_WIDTH}
                options={choices(def, current).map((s) => ({
                  value: String(s),
                  label: secsLabel(s),
                }))}
                value={String(current)}
                onChange={(v) => onChange(withInterval(settings, def.id, Number(v)))}
              />
            </Row>
          );
        })}
      </Section>
      <ThresholdSettings settings={settings} onChange={onChange} />
    </>
  );
}
