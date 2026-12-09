import { useState } from 'react';
import type { SmartVizSettings } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';
import { Button } from '../../components/Button';
import { Checkbox } from '../../shared/ui/checkbox';
import { EmptyState } from '../../shared/ui/empty-state';
import { SearchInput } from '../../shared/ui/search-input';
import { SMART_VIZ_DEFAULTS } from '../../stores/settings';
import { normSearch, Toggle } from '../settings/controls';
import { GroupBlock, Section } from '../settings/SettingsView';
import { isVizKind, VIZ_EXAMPLES, VIZ_KINDS, type VizKind } from './match';
import { kindLabel } from './kinds';

/**
 * «Визуализация команд» in Settings → Терминал, a group of its own (ТЗ §23
 * «Предусмотреть отключение визуализации»): on/off, and the commands not to
 * suggest for — with a filter by name or example command.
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
  const [query, setQuery] = useState('');
  // Kinds of another build stay muted as they are; shown so nothing is hidden.
  const foreign = v.muted.filter((k) => !isVizKind(k));
  const setKind = (kind: VizKind, on: boolean) =>
    onChange({
      muted: on ? v.muted.filter((k) => k !== kind) : [...v.muted.filter((k) => k !== kind), kind],
    });
  const q = normSearch(query);
  const kinds = q
    ? VIZ_KINDS.filter((k) => normSearch(`${kindLabel(k)} ${VIZ_EXAMPLES[k]} ${k}`).includes(q))
    : VIZ_KINDS;
  const on = VIZ_KINDS.filter((k) => !v.muted.includes(k)).length;

  return (
    <Section title={t('smartviz.settings.title')} subtitle={t('smartviz.settings.subtitle')}>
      <Toggle
        id="smartViz"
        label={t('smartviz.settings.enabled')}
        hint={t('smartviz.settings.enabledHint')}
        checked={v.enabled}
        onChange={(enabled) => onChange({ enabled })}
      />
      <GroupBlock id="smartVizKinds" className="flex flex-col gap-3 py-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1 basis-60">
            <p className="text-body font-medium">{t('smartviz.settings.kinds')}</p>
            <p className="text-caption text-muted-foreground">
              {t('smartviz.settings.kindsHint')} · {on} из {VIZ_KINDS.length}
            </p>
          </div>
          <SearchInput
            aria-label="Найти команду"
            placeholder="Найти команду"
            value={query}
            onValueChange={setQuery}
            className="ml-auto w-60 max-w-full"
          />
        </div>
        {kinds.length === 0 ? (
          <EmptyState
            fill={false}
            title={t('ui4.admin.noMatch')}
            action={<Button onClick={() => setQuery('')}>{t('ui4.admin.resetFilter')}</Button>}
          />
        ) : (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-x-4 gap-y-1">
            {kinds.map((kind) => (
              <li key={kind}>
                <label className="flex min-h-(--h-md) items-center gap-2 rounded-lg px-1 text-body hover:bg-accent">
                  <Checkbox
                    aria-label={`${kindLabel(kind)} (${VIZ_EXAMPLES[kind]})`}
                    checked={!v.muted.includes(kind)}
                    disabled={!v.enabled}
                    onCheckedChange={(c) => setKind(kind, c === true)}
                  />
                  <span className="min-w-0 truncate">{kindLabel(kind)}</span>
                  <code className="min-w-0 truncate font-mono text-mono text-muted-foreground">
                    {VIZ_EXAMPLES[kind]}
                  </code>
                </label>
              </li>
            ))}
          </ul>
        )}
        {foreign.length > 0 && (
          <p className="text-caption text-muted-foreground">
            {foreign.map((kind) => t('smartviz.settings.unknown', { kind })).join(' · ')}
          </p>
        )}
      </GroupBlock>
    </Section>
  );
}
