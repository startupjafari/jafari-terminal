import type { Settings } from '@jafari-terminal/shared-types';

import { t } from '../../../shared/i18n';
import { Row, Section, Segments } from '../../settings/SettingsView';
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
 * load thresholds (`ThresholdSettings`).
 */
export function MonitoringSettings({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (monitoring: Settings['monitoring']) => void;
}) {
  const changed = Object.keys(settings.monitoring?.intervals ?? {}).length > 0;
  return (
    <>
      <Section
        title={t('perf.title')}
        subtitle={t('perf.subtitle')}
        actions={
          changed ? (
            <button
              type="button"
              onClick={() =>
                onChange({ intervals: {}, thresholds: settings.monitoring?.thresholds ?? {} })
              }
              className="rounded-md px-2 text-sm text-primary hover:underline"
            >
              {t('perf.reset')}
            </button>
          ) : undefined
        }
      >
        {MONITORS.map((def) => {
          const current = intervalSecs(def.id, settings);
          return (
            <Row
              key={def.id}
              label={t(def.label)}
              hint={`${t(def.hint)} ${t('perf.byDefault', { v: secsLabel(def.defaultSecs) })}`}
            >
              <Segments
                label={t(def.label)}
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
