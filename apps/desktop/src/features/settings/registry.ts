import {
  Gauge,
  Keyboard,
  Palette,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';
import type { Settings } from '@jafari-terminal/shared-types';

import { SYSTEM_ACCENT_LABEL } from '../../app/accent';
import { RUN_IN_BACKGROUND_LABEL } from '../../app/background';
import { ACTIONS } from '../../app/shortcuts';
import { t } from '../../shared/i18n';
import { MONITORS } from '../server/perf/intervals';

/**
 * What the Settings window is made of: its panes in their groups (the
 * sidebar), what each pane is for (its header), which settings «Сбросить
 * раздел» puts back, and every setting the search can find (`SETTINGS_INDEX`).
 * The pane components give each of those settings the same id
 * (`<Row id>` → `data-setting`), so a hit scrolls to it; a test checks that
 * every id here is on its pane.
 */
export type SettingsPaneId =
  'general' | 'appearance' | 'hotkeys' | 'terminal' | 'monitoring' | 'security' | 'logs';

/** Top-level settings a pane owns: what «Сбросить раздел» restores. */
export type SettingsKey = keyof Settings;

export interface SettingsPaneMeta {
  id: SettingsPaneId;
  label: string;
  icon: LucideIcon;
  /** One line under the pane's title. */
  description: string;
  /** Settings «Сбросить раздел» restores; empty — the pane has only actions. */
  keys: readonly SettingsKey[];
}

export interface SettingsGroup {
  label: string;
  panes: readonly SettingsPaneMeta[];
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  {
    label: 'Приложение',
    panes: [
      {
        id: 'general',
        label: 'Общие',
        icon: SlidersHorizontal,
        description:
          'Запуск и восстановление рабочего пространства, завершение работы, уведомления',
        keys: [
          'restoreOnStartup',
          'confirmCloseWithSessions',
          'runInBackground',
          'systemNotifications',
        ],
      },
      {
        id: 'appearance',
        label: 'Внешний вид',
        icon: Palette,
        description: 'Тема, акцентный цвет, масштаб и плотность интерфейса, заголовок окна',
        keys: ['theme', 'useSystemAccent', 'uiScale', 'uiDensity', 'windowChrome'],
      },
      {
        id: 'hotkeys',
        label: 'Горячие клавиши',
        icon: Keyboard,
        description: 'Сочетания клавиш всех команд: поиск, переназначение, конфликты',
        keys: ['keybindings'],
      },
    ],
  },
  {
    label: 'Терминал и серверы',
    panes: [
      {
        id: 'terminal',
        label: 'Терминал',
        icon: SquareTerminal,
        description: 'Оболочка, шрифт и курсор, прокрутка, вставка и визуализация команд',
        keys: ['terminal', 'smartViz'],
      },
      {
        id: 'monitoring',
        label: 'Мониторинг',
        icon: Gauge,
        description: 'Как часто опрашиваются серверы и когда нагрузка считается высокой',
        keys: ['monitoring'],
      },
    ],
  },
  {
    label: 'Данные и защита',
    panes: [
      {
        id: 'security',
        label: 'Безопасность',
        icon: ShieldCheck,
        description: 'Хранилище паролей, доверенные SSH-ключи и защита сохранённых паролей',
        keys: [],
      },
      {
        id: 'logs',
        label: 'Журналы',
        icon: ScrollText,
        description: 'Запись вывода сессий в файлы, хранение и сами файлы журналов',
        keys: ['sessionLogging'],
      },
    ],
  },
];

/** Every pane, in sidebar order (arrow keys follow it). */
export const SETTINGS_PANES: readonly SettingsPaneMeta[] = SETTINGS_GROUPS.flatMap((g) => g.panes);

export function isSettingsPane(v: unknown): v is SettingsPaneId {
  return SETTINGS_PANES.some((p) => p.id === v);
}

export function paneMeta(id: SettingsPaneId): SettingsPaneMeta {
  return SETTINGS_PANES.find((p) => p.id === id)!;
}

export function paneLabel(id: SettingsPaneId): string {
  return paneMeta(id).label;
}

/** The pane's settings as the defaults have them: the patch «Сбросить раздел» saves. */
export function resetPatch(id: SettingsPaneId, defaults: Settings): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const k of paneMeta(id).keys) (out as Record<string, unknown>)[k] = defaults[k];
  return out;
}

/** Whether the pane's settings differ from the defaults (the reset button is live). */
export function paneChanged(id: SettingsPaneId, settings: Settings, defaults: Settings): boolean {
  return paneMeta(id).keys.some((k) => JSON.stringify(settings[k]) !== JSON.stringify(defaults[k]));
}

// ---- the search ------------------------------------------------------------------

export interface SettingEntry {
  /** `data-setting` of its row. */
  id: string;
  pane: SettingsPaneId;
  label: string;
  /** More words it is found by (English names, synonyms). */
  keywords?: string;
}

const STATIC_ENTRIES: readonly SettingEntry[] = [
  // Общие
  {
    id: 'restoreOnStartup',
    pane: 'general',
    label: 'Восстанавливать вкладки и панели',
    keywords: 'запуск старт рабочее пространство workspace restore сессии',
  },
  {
    id: 'confirmClose',
    pane: 'general',
    label: 'Спрашивать перед закрытием с активными сессиями',
    keywords: 'выход завершение работы закрыть quit',
  },
  {
    id: 'runInBackground',
    pane: 'general',
    label: RUN_IN_BACKGROUND_LABEL,
    keywords: 'трей фон tray туннели завершение',
  },
  {
    id: 'systemNotifications',
    pane: 'general',
    label: 'Системные уведомления',
    keywords: 'notifications оповещения',
  },
  // Внешний вид
  {
    id: 'theme',
    pane: 'appearance',
    label: 'Тема',
    keywords: 'тёмная светлая системная dark light',
  },
  { id: 'accent', pane: 'appearance', label: SYSTEM_ACCENT_LABEL, keywords: 'цвет accent' },
  {
    id: 'uiScale',
    pane: 'appearance',
    label: 'Масштаб интерфейса',
    keywords: 'zoom размер увеличение',
  },
  {
    id: 'uiDensity',
    pane: 'appearance',
    label: 'Плотность интерфейса',
    keywords: 'компактная обычная density',
  },
  {
    id: 'windowChrome',
    pane: 'appearance',
    label: 'Заголовок окна',
    keywords: 'title bar встроенный системный рамка',
  },
  {
    id: 'appearancePreview',
    pane: 'appearance',
    label: 'Предпросмотр оформления',
    keywords: 'preview образец',
  },
  // Терминал
  {
    id: 'defaultShell',
    pane: 'terminal',
    label: 'Оболочка по умолчанию',
    keywords: 'shell bash zsh powershell cmd fish',
  },
  { id: 'fontFamily', pane: 'terminal', label: 'Шрифт', keywords: 'font family моноширинный' },
  { id: 'fontSize', pane: 'terminal', label: 'Размер шрифта', keywords: 'font size' },
  { id: 'cursorBlink', pane: 'terminal', label: 'Мигающий курсор', keywords: 'cursor blink' },
  {
    id: 'terminalPreview',
    pane: 'terminal',
    label: 'Предпросмотр терминала',
    keywords: 'цветовая схема палитра colors preview',
  },
  {
    id: 'scrollback',
    pane: 'terminal',
    label: 'Строк прокрутки',
    keywords: 'scrollback история буфер',
  },
  { id: 'renderer', pane: 'terminal', label: 'Отрисовка', keywords: 'webgl dom gpu renderer' },
  {
    id: 'copyOnSelect',
    pane: 'terminal',
    label: 'Копировать при выделении',
    keywords: 'буфер обмена clipboard copy',
  },
  {
    id: 'confirmMultilinePaste',
    pane: 'terminal',
    label: 'Подтверждать многострочную вставку',
    keywords: 'вставка paste',
  },
  {
    id: 'smartViz',
    pane: 'terminal',
    label: 'Визуализация команд',
    keywords: 'smart viz подсказки таблица график вывод',
  },
  {
    id: 'smartVizKinds',
    pane: 'terminal',
    label: 'Команды для визуализации',
    keywords: 'smart viz docker ps df top kubectl список команд',
  },
  // Безопасность
  {
    id: 'keychain',
    pane: 'security',
    label: 'Системное хранилище паролей',
    keywords: 'keychain credential manager secret service',
  },
  {
    id: 'passwordTarget',
    pane: 'security',
    label: 'Куда сохраняются новые пароли',
    keywords: 'пароль password',
  },
  {
    id: 'knownHostsImport',
    pane: 'security',
    label: 'Импорт из known_hosts',
    keywords: 'ssh ключи хосты импорт',
  },
  {
    id: 'knownHosts',
    pane: 'security',
    label: 'Доверенные SSH-ключи',
    keywords: 'known_hosts отпечаток fingerprint хосты',
  },
  {
    id: 'vault',
    pane: 'security',
    label: 'Зашифрованное хранилище паролей',
    keywords: 'vault мастер-пароль шифрование блокировка защита master password lock',
  },
  // Журналы
  {
    id: 'autoLog',
    pane: 'logs',
    label: 'Записывать все новые сессии',
    keywords: 'лог log запись',
  },
  {
    id: 'stripAnsi',
    pane: 'logs',
    label: 'Убирать цвета и управляющие последовательности',
    keywords: 'ansi escape',
  },
  {
    id: 'maxFileMib',
    pane: 'logs',
    label: 'Максимальный размер файла',
    keywords: 'ротация rotation мегабайт',
  },
  {
    id: 'keepFiles',
    pane: 'logs',
    label: 'Хранить файлов на сессию',
    keywords: 'хранение retention',
  },
  { id: 'logFiles', pane: 'logs', label: 'Файлы журналов', keywords: 'логи экспорт удалить' },
];

/** Threshold rows of Мониторинг, as `ThresholdSettings` names them. */
export const THRESHOLD_ROW_LABELS = {
  cpu: 'perf.th.cpu',
  ram: 'perf.th.ram',
  disk: 'perf.th.disk',
  load: 'perf.th.load',
} as const;

/**
 * Every setting the search finds: the rows above, each monitor's interval,
 * each threshold and every command's shortcut (a row of the hotkeys table).
 * Built when asked: the labels come from the current language.
 */
export function settingsIndex(): SettingEntry[] {
  return [
    ...STATIC_ENTRIES,
    ...MONITORS.map((m): SettingEntry => ({
      id: `interval:${m.id}`,
      pane: 'monitoring',
      label: t(m.label),
      keywords: 'интервал опрос обновление interval',
    })),
    ...Object.entries(THRESHOLD_ROW_LABELS).map(([id, key]): SettingEntry => ({
      id: `threshold:${id}`,
      pane: 'monitoring',
      label: `${t('perf.th.title')}: ${t(key)}`,
      keywords: 'порог нагрузка threshold',
    })),
    ...ACTIONS.map((a): SettingEntry => ({
      id: `hotkey:${a.id}`,
      pane: 'hotkeys',
      label: a.label,
      keywords: `сочетание клавиш ${a.group}`,
    })),
  ];
}

const norm = (s: string) => s.toLowerCase().replaceAll('ё', 'е');

/**
 * The settings `query` names: every word must be in the label, the keywords
 * or the pane's name. Labels that start with the query come first, then
 * labels that hold it, then the rest — settings before commands' shortcuts;
 * at most `limit`.
 */
export function searchSettings(query: string, index = settingsIndex(), limit = 40): SettingEntry[] {
  const q = norm(query.trim());
  if (!q) return [];
  const words = q.split(/\s+/);
  const scored: { e: SettingEntry; score: number }[] = [];
  for (const e of index) {
    const label = norm(e.label);
    const hay = `${label} ${norm(e.keywords ?? '')} ${norm(paneLabel(e.pane))}`;
    if (!words.every((w) => hay.includes(w))) continue;
    // Settings before the shortcuts of commands named alike («Шрифт» before «Шрифт крупнее»).
    const score =
      (label.startsWith(q) ? 0 : label.includes(q) ? 1 : 2) + (e.pane === 'hotkeys' ? 3 : 0);
    scored.push({ e, score });
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((s) => s.e);
}
