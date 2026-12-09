import type { Settings } from '@jafari-terminal/shared-types';

import { RUN_IN_BACKGROUND_LABEL, runInBackgroundHint } from '../../app/background';
import { OS } from '../../app/platform';
import type { SettingsPatch } from '../../stores/settings';
import { MonitoringSettings } from '../server/perf/MonitoringSettings';
import { AccountPane } from '../team/AccountPane';
import { UpdatesPane } from '../updates/UpdatesPane';
import { AppearancePane } from './AppearancePane';
import { HotkeysSection } from './HotkeysSection';
import { KnownHostsSection } from './KnownHostsSection';
import { LogsSection } from './LogsSection';
import { saveSettings } from './saveStatus';
import { PasswordStorageSection, ProtectionSection, useSecretsLoaded } from './SecretsSection';
import { Section } from './SettingsView';
import { TerminalPane } from './TerminalSettingsSection';
import { Toggle } from './controls';

export {
  isSettingsPane,
  paneLabel,
  SETTINGS_PANES,
  type SettingsPaneId,
  type SettingsPaneMeta,
} from './registry';
import type { SettingsPaneId } from './registry';

/** Saves a change at once (settings have no «Apply»); the header says how it went. */
export function apply(patch: SettingsPatch): Promise<boolean> {
  return saveSettings(patch);
}

/** One pane's groups; `settings` are loaded. */
export function SettingsPane({ id, settings }: { id: SettingsPaneId; settings: Settings }) {
  switch (id) {
    case 'general':
      return <GeneralPane settings={settings} />;
    case 'appearance':
      return <AppearancePane settings={settings} onChange={apply} />;
    case 'terminal':
      return (
        <TerminalPane
          value={settings.terminal}
          smartViz={settings.smartViz}
          onChange={(terminal) => apply({ terminal })}
          onSmartViz={(smartViz) => apply({ smartViz })}
        />
      );
    case 'hotkeys':
      return (
        <HotkeysSection
          value={settings.keybindings}
          onChange={(keybindings) => apply({ keybindings })}
        />
      );
    case 'updates':
      return <UpdatesPane settings={settings} onChange={apply} />;
    case 'account':
      return <AccountPane />;
    case 'security':
      return <SecurityPane />;
    case 'monitoring':
      return (
        <MonitoringSettings settings={settings} onChange={(monitoring) => apply({ monitoring })} />
      );
    case 'logs':
      return (
        <LogsSection
          value={settings.sessionLogging}
          onChange={(sessionLogging) => apply({ sessionLogging })}
        />
      );
  }
}

/** Безопасность: password storage, trusted SSH keys, the vault — loaded once for all three. */
function SecurityPane() {
  useSecretsLoaded();
  return (
    <>
      <PasswordStorageSection />
      <KnownHostsSection />
      <ProtectionSection />
    </>
  );
}

/** Общие: what happens on start, on close, and while the window is away. */
function GeneralPane({ settings }: { settings: Settings }) {
  return (
    <>
      <Section
        title="Запуск и восстановление рабочего пространства"
        subtitle="Что Jafari Terminal открывает при запуске"
      >
        <Toggle
          id="restoreOnStartup"
          label="Восстанавливать вкладки и панели"
          hint="Локальные терминалы запускаются заново; SSH-панели ждут нажатия «Подключить»"
          checked={settings.restoreOnStartup}
          onChange={(restoreOnStartup) => apply({ restoreOnStartup })}
        />
      </Section>
      <Section title="Завершение работы" subtitle="Что происходит, когда окно закрывают">
        <Toggle
          id="confirmClose"
          label="Спрашивать перед закрытием с активными сессиями"
          hint="Закрытие окна завершает локальные терминалы и SSH-подключения"
          checked={settings.confirmCloseWithSessions}
          onChange={(confirmCloseWithSessions) => apply({ confirmCloseWithSessions })}
        />
        <Toggle
          id="runInBackground"
          label={RUN_IN_BACKGROUND_LABEL}
          hint={runInBackgroundHint(OS)}
          checked={settings.runInBackground}
          onChange={(runInBackground) => apply({ runInBackground })}
        />
      </Section>
      <Section title="Уведомления" subtitle="Когда окно Jafari Terminal в фоне">
        <Toggle
          id="systemNotifications"
          label="Системные уведомления"
          hint="Только пока окно не в фокусе: потеряно SSH-соединение, остановился туннель, закончилась долгая передача файлов или передача не удалась"
          checked={settings.systemNotifications}
          onChange={(systemNotifications) => apply({ systemNotifications })}
        />
      </Section>
    </>
  );
}
