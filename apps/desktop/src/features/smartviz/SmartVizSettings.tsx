import type { SmartVizSettings } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { Checkbox } from '../../shared/ui/checkbox';
import { SMART_VIZ_DEFAULTS } from '../../stores/settings';
import { GroupBlock, Section } from '../settings/SettingsView';
import { Toggle } from '../settings/TerminalSettingsSection';
import { isVizKind, VIZ_EXAMPLES, VIZ_KINDS, type VizKind } from './match';
import { kindLabel } from './kinds';

/**
 * «Визуализация команд» in Settings → Терминал (ТЗ §23 «Предусмотреть
 * отключение визуализации»): on/off, and the commands not to suggest for.
 */
export function SmartVizSettingsSection({
  value,
  onChange,
}: {
  /** Absent in settings from a build without the group. */
  value: SmartVizSettings | undefined;
  onChange: (patch: Partial<SmartVizSettings>) => void;
}) {
  const v = value ?? SMART_VIZ_DEFAULTS;
  // Kinds of another build stay muted as they are; shown so nothing is hidden.
  const foreign = v.muted.filter((k) => !isVizKind(k));
  const setKind = (kind: VizKind, on: boolean) =>
    onChange({
      muted: on ? v.muted.filter((k) => k !== kind) : [...v.muted.filter((k) => k !== kind), kind],
    });

  return (
    <Section title={t('smartviz.settings.title')} subtitle={t('smartviz.settings.subtitle')}>
      <Toggle
        label={t('smartviz.settings.enabled')}
        hint={t('smartviz.settings.enabledHint')}
        checked={v.enabled}
        onChange={(enabled) => onChange({ enabled })}
      />
      <GroupBlock>
        <p className="text-sm font-medium">{t('smartviz.settings.kinds')}</p>
        <p className="text-xs text-muted-foreground">{t('smartviz.settings.kindsHint')}</p>
        <ul className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-x-4 gap-y-1">
          {VIZ_KINDS.map((kind) => (
            <li key={kind}>
              <label className="flex min-h-(--h-md) items-center gap-2 text-sm">
                <Checkbox
                  aria-label={`${kindLabel(kind)} (${VIZ_EXAMPLES[kind]})`}
                  checked={!v.muted.includes(kind)}
                  disabled={!v.enabled}
                  onCheckedChange={(c) => setKind(kind, c === true)}
                />
                <span className="min-w-0 truncate">{kindLabel(kind)}</span>
                <code className="min-w-0 truncate text-xs text-muted-foreground">
                  {VIZ_EXAMPLES[kind]}
                </code>
              </label>
            </li>
          ))}
        </ul>
        {foreign.length > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            {foreign.map((kind) => t('smartviz.settings.unknown', { kind })).join(' · ')}
          </p>
        )}
      </GroupBlock>
    </Section>
  );
}
