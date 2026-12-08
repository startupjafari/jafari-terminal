import {
  // ── s7d ──
  Gauge,
  // ── end s7d ──
  Keyboard,
  Palette,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';
import type { Settings, Theme, UiDensity, WindowChrome } from '@jafari-terminal/shared-types';

import { SYSTEM_ACCENT_LABEL, systemAccentHint } from '../../app/accent';
import { RUN_IN_BACKGROUND_LABEL, runInBackgroundHint } from '../../app/background';
import { OS } from '../../app/platform';
import { describeError } from '../../ipc/errors';
import {
  restartNeeded,
  useChromeInfo,
  WINDOW_CHROME_RESTART,
  windowChromeHint,
} from '../../layouts/windowChrome';
import { useSettings, type SettingsPatch } from '../../stores/settings';
import { toast } from '../../stores/toasts';
import { HotkeysSection } from './HotkeysSection';
import { KnownHostsSection } from './KnownHostsSection';
import { LogsSection } from './LogsSection';
import { SecretsSection } from './SecretsSection';
import { Row, Section, Segments } from './SettingsView';
import { TerminalSettingsSection, Toggle } from './TerminalSettingsSection';
// ── s7d ──
import { MonitoringSettings } from '../server/perf/MonitoringSettings';
// ── end s7d ──
// ── s7b: smart visualization ──
import { SmartVizSettingsSection } from '../smartviz/SmartVizSettings';
// ── end s7b ──

/** The Settings window's panes, in toolbar / list order. */
export type SettingsPaneId =
  | 'general'
  | 'appearance'
  | 'terminal'
  | 'hotkeys'
  | 'security'
  // ── s7d ──
  | 'monitoring'
  // ── end s7d ──
  | 'logs';

export interface SettingsPaneMeta {
  id: SettingsPaneId;
  label: string;
  icon: LucideIcon;
}

export const SETTINGS_PANES: readonly SettingsPaneMeta[] = [
  { id: 'general', label: 'Общие', icon: SlidersHorizontal },
  { id: 'appearance', label: 'Вид', icon: Palette },
  { id: 'terminal', label: 'Терминал', icon: SquareTerminal },
  { id: 'hotkeys', label: 'Клавиши', icon: Keyboard },
  { id: 'security', label: 'Безопасность', icon: ShieldCheck },
  // ── s7d: server monitoring intervals ──
  { id: 'monitoring', label: 'Мониторинг', icon: Gauge },
  // ── end s7d ──
  { id: 'logs', label: 'Журналы', icon: ScrollText },
];

export function isSettingsPane(v: unknown): v is SettingsPaneId {
  return SETTINGS_PANES.some((p) => p.id === v);
}

export function paneLabel(id: SettingsPaneId): string {
  return SETTINGS_PANES.find((p) => p.id === id)?.label ?? 'Настройки';
}

const THEMES: { value: Theme; label: string }[] = [
  { value: 'dark', label: 'Тёмная' },
  { value: 'light', label: 'Светлая' },
  { value: 'system', label: 'Как в системе' },
];

const DENSITIES: { value: UiDensity; label: string }[] = [
  { value: 'compact', label: 'Компактная' },
  { value: 'comfortable', label: 'Обычная' },
];

const CHROMES: { value: WindowChrome; label: string }[] = [
  { value: 'integrated', label: 'Встроенный' },
  { value: 'native', label: 'Системный' },
];

/**
 * «Заголовок окна» (ADR-0019). Windows and Linux switch the open windows at
 * once; on macOS the windows keep their title bar until the next start, and
 * the hint says so while the choice differs from what they have.
 */
function WindowChromeRow({ value }: { value: WindowChrome }) {
  const info = useChromeInfo();
  return (
    <Row
      label="Заголовок окна"
      hint={restartNeeded(info, value) ? WINDOW_CHROME_RESTART : windowChromeHint(OS)}
    >
      <Segments
        label="Заголовок окна"
        options={CHROMES}
        value={value}
        onChange={(windowChrome) => apply({ windowChrome })}
      />
    </Row>
  );
}

/** Saves a change at once (settings have no «Apply»); a refusal is shown as a toast. */
async function apply(patch: SettingsPatch) {
  try {
    await useSettings.getState().save(patch);
  } catch (e) {
    toast.error(describeError(e));
  }
}

/** One pane's groups; `settings` are loaded. */
export function SettingsPane({ id, settings }: { id: SettingsPaneId; settings: Settings }) {
  switch (id) {
    case 'general':
      return (
        <>
          <Section
            title="Запуск и закрытие"
            subtitle="Что Jafari Terminal делает при открытии и закрытии"
          >
            <Toggle
              label="Восстанавливать вкладки и панели"
              hint="Локальные терминалы запускаются заново; SSH-панели ждут нажатия «Подключить»"
              checked={settings.restoreOnStartup}
              onChange={(restoreOnStartup) => apply({ restoreOnStartup })}
            />
            <Toggle
              label="Спрашивать перед закрытием с активными сессиями"
              hint="Закрытие окна завершает локальные терминалы и SSH-подключения"
              checked={settings.confirmCloseWithSessions}
              onChange={(confirmCloseWithSessions) => apply({ confirmCloseWithSessions })}
            />
            <Toggle
              label={RUN_IN_BACKGROUND_LABEL}
              hint={runInBackgroundHint(OS)}
              checked={settings.runInBackground}
              onChange={(runInBackground) => apply({ runInBackground })}
            />
          </Section>
          <Section title="Уведомления" subtitle="Когда окно Jafari Terminal в фоне">
            <Toggle
              label="Системные уведомления"
              hint="Только пока окно не в фокусе: потеряно SSH-соединение, остановился туннель, закончилась долгая передача файлов или передача не удалась"
              checked={settings.systemNotifications}
              onChange={(systemNotifications) => apply({ systemNotifications })}
            />
          </Section>
        </>
      );
    case 'appearance':
      return (
        <Section title="Оформление" subtitle="Тема, цвет акцента, плотность и заголовок окна">
          <Row label="Тема">
            <Segments
              label="Тема"
              options={THEMES}
              value={settings.theme}
              onChange={(theme) => apply({ theme })}
            />
          </Row>
          <Toggle
            label={SYSTEM_ACCENT_LABEL}
            hint={systemAccentHint(OS)}
            checked={settings.useSystemAccent}
            onChange={(useSystemAccent) => apply({ useSystemAccent })}
          />
          <Row
            label="Плотность интерфейса"
            hint="Обычная — кнопки и строки крупнее, удобнее на сенсорном экране"
          >
            <Segments
              label="Плотность интерфейса"
              options={DENSITIES}
              value={settings.uiDensity}
              onChange={(uiDensity) => apply({ uiDensity })}
            />
          </Row>
          <WindowChromeRow value={settings.windowChrome} />
        </Section>
      );
    case 'terminal':
      return (
        <>
          <TerminalSettingsSection
            value={settings.terminal}
            onChange={(terminal) => apply({ terminal })}
          />
          {/* ── s7b ── */}
          <SmartVizSettingsSection
            value={settings.smartViz}
            onChange={(smartViz) => apply({ smartViz })}
          />
          {/* ── end s7b ── */}
        </>
      );
    case 'hotkeys':
      return (
        <HotkeysSection
          value={settings.keybindings}
          onChange={(keybindings) => apply({ keybindings })}
        />
      );
    case 'security':
      return (
        <>
          <SecretsSection />
          <KnownHostsSection />
        </>
      );
    // ── s7d ──
    case 'monitoring':
      return (
        <MonitoringSettings settings={settings} onChange={(monitoring) => apply({ monitoring })} />
      );
    // ── end s7d ──
    case 'logs':
      return (
        <LogsSection
          value={settings.sessionLogging}
          onChange={(sessionLogging) => apply({ sessionLogging })}
        />
      );
  }
}
