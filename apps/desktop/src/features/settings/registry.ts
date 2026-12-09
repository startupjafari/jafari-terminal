import {
  ArrowUpCircle,
  Gauge,
  Keyboard,
  Palette,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import type { Settings } from '@jafari-terminal/shared-types';

import { SYSTEM_ACCENT_LABEL, systemAccentHint } from '../../app/accent';
import { RUN_IN_BACKGROUND_LABEL, runInBackgroundHint } from '../../app/background';
import { OS } from '../../app/platform';
import { ACTIONS } from '../../app/shortcuts';
import { windowChromeHint } from '../../layouts/windowChrome';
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
  | 'general'
  | 'appearance'
  | 'hotkeys'
  | 'updates'
  | 'terminal'
  | 'monitoring'
  | 'security'
  | 'logs'
  /** Team mode: the account (features/team/AccountPane). */
  | 'account';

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
      {
        id: 'updates',
        label: 'Обновления',
        icon: ArrowUpCircle,
        description: 'Версия программы, проверка и установка новых версий',
        keys: ['updates'],
      },
      // ── teams ──
      {
        id: 'account',
        label: t('team.account.pane'),
        icon: UserRound,
        description: t('team.account.paneDescription'),
        keys: [],
      },
      // ── end teams ──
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
  /**
   * Its description, as its row shows it (or the part of it that does not
   * depend on state); found by the search and shown under a hit that
   * matched it.
   */
  hint?: string;
  /** More words it is found by (English names, synonyms). */
  keywords?: string;
}

const staticEntries = (): SettingEntry[] => [
  // Общие
  {
    id: 'restoreOnStartup',
    pane: 'general',
    label: 'Восстанавливать вкладки и панели',
    hint: 'Локальные терминалы запускаются заново; SSH-панели ждут нажатия «Подключить»',
    keywords: 'запуск старт рабочее пространство workspace restore сессии',
  },
  {
    id: 'confirmClose',
    pane: 'general',
    label: 'Спрашивать перед закрытием с активными сессиями',
    hint: 'Закрытие окна завершает локальные терминалы и SSH-подключения',
    keywords: 'выход завершение работы закрыть quit',
  },
  {
    id: 'runInBackground',
    pane: 'general',
    label: RUN_IN_BACKGROUND_LABEL,
    hint: runInBackgroundHint(OS),
    keywords: 'трей фон tray туннели завершение',
  },
  {
    id: 'systemNotifications',
    pane: 'general',
    label: 'Системные уведомления',
    hint: 'Только пока окно не в фокусе: потеряно SSH-соединение, остановился туннель, закончилась долгая передача файлов или передача не удалась',
    keywords: 'notifications оповещения',
  },
  // Аккаунт (team mode)
  {
    id: 'teamMode',
    pane: 'account',
    label: t('team.account.mode'),
    keywords: 'личный режим без аккаунта команда personal team mode',
  },
  {
    id: 'teamAccount',
    pane: 'account',
    label: t('team.account.account'),
    keywords:
      'войти выйти команда пространство устройство сертификат синхронизация team server sign in login logout account',
  },
  // Обновления
  {
    id: 'updatesCheck',
    pane: 'updates',
    label: 'Проверить обновления',
    keywords: 'update версия новая upgrade релиз установить',
  },
  {
    id: 'updatesAuto',
    pane: 'updates',
    label: 'Проверять обновления автоматически',
    hint: 'При запуске и раз в сутки. Скачивается и ставится только по кнопке «Установить»',
    keywords: 'update автообновление auto',
  },
  // Внешний вид
  {
    id: 'theme',
    pane: 'appearance',
    label: 'Тема',
    hint: '«Как в системе» следует за светлым и тёмным режимом ОС',
    keywords: 'тёмная светлая системная dark light',
  },
  {
    id: 'accent',
    pane: 'appearance',
    label: SYSTEM_ACCENT_LABEL,
    hint: systemAccentHint(OS),
    keywords: 'цвет accent',
  },
  {
    id: 'uiScale',
    pane: 'appearance',
    label: 'Масштаб интерфейса',
    hint: 'Всё окно целиком, вместе с терминалом; применяется сразу во всех окнах',
    keywords: 'zoom размер увеличение',
  },
  {
    id: 'uiDensity',
    pane: 'appearance',
    label: 'Плотность интерфейса',
    hint: 'Обычная — кнопки и строки крупнее, удобнее на сенсорном экране',
    keywords: 'компактная обычная density',
  },
  {
    id: 'windowChrome',
    pane: 'appearance',
    label: 'Заголовок окна',
    hint: windowChromeHint(OS),
    keywords: 'title bar встроенный системный рамка',
  },
  {
    id: 'appearancePreview',
    pane: 'appearance',
    label: 'Предпросмотр оформления',
    hint: 'Элементы интерфейса с выбранным оформлением',
    keywords: 'preview образец',
  },
  // Терминал
  {
    id: 'defaultShell',
    pane: 'terminal',
    label: 'Оболочка по умолчанию',
    hint: 'Для новых локальных терминалов',
    keywords: 'shell bash zsh powershell cmd fish',
  },
  {
    id: 'fontFamily',
    pane: 'terminal',
    label: 'Шрифт',
    hint: 'CSS font-family; пусто — встроенный моноширинный набор',
    keywords: 'font family моноширинный',
  },
  { id: 'fontSize', pane: 'terminal', label: 'Размер шрифта', keywords: 'font size' },
  { id: 'cursorBlink', pane: 'terminal', label: 'Мигающий курсор', keywords: 'cursor blink' },
  {
    id: 'terminalPreview',
    pane: 'terminal',
    label: 'Предпросмотр терминала',
    hint: t('settings.preview.terminalNote'),
    keywords: 'цветовая схема палитра colors preview',
  },
  {
    id: 'scrollback',
    pane: 'terminal',
    label: 'Строк прокрутки',
    hint: 'память растёт с каждой вкладкой',
    keywords: 'scrollback история буфер',
  },
  {
    id: 'renderer',
    pane: 'terminal',
    label: 'Отрисовка',
    hint: 'Авто: WebGL, если есть видеоускорение',
    keywords: 'webgl dom gpu renderer',
  },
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
    hint: 'Перевод строки во вставке выполняет команду сразу',
    keywords: 'вставка paste',
  },
  {
    id: 'smartViz',
    pane: 'terminal',
    label: 'Визуализация команд',
    hint: t('smartviz.settings.enabledHint'),
    keywords: 'smart viz подсказки таблица график вывод',
  },
  {
    id: 'smartVizKinds',
    pane: 'terminal',
    label: 'Команды для визуализации',
    hint: t('smartviz.settings.kindsHint'),
    keywords: 'smart viz docker ps df top kubectl список команд',
  },
  // Безопасность
  {
    id: 'keychain',
    pane: 'security',
    label: 'Системное хранилище паролей',
    hint: 'Пароли хранятся в системном хранилище и защищены вашей учётной записью',
    keywords: 'keychain credential manager secret service',
  },
  {
    id: 'passwordTarget',
    pane: 'security',
    label: 'Куда сохраняются новые пароли',
    hint: 'Пароли никогда не пишутся в базу, журналы или файлы конфигурации',
    keywords: 'пароль password',
  },
  {
    id: 'knownHostsImport',
    pane: 'security',
    label: 'Импорт из known_hosts',
    hint: 'Ключи из файла OpenSSH становятся доверенными; хэшированные имена и шаблоны пропускаются',
    keywords: 'ssh ключи хосты импорт',
  },
  {
    id: 'knownHosts',
    pane: 'security',
    label: 'Доверенные SSH-ключи',
    hint: 'Новый ключ не принимается сам; при смене ключа подключение блокируется, пока старый не удалён здесь',
    keywords: 'known_hosts отпечаток fingerprint хосты',
  },
  {
    id: 'vault',
    pane: 'security',
    label: 'Зашифрованное хранилище паролей',
    hint: 'Пароли шифруются ключом из мастер-пароля (Argon2id + XChaCha20-Poly1305); мастер-пароль нигде не сохраняется',
    keywords: 'vault мастер-пароль шифрование блокировка защита master password lock',
  },
  // Журналы
  {
    id: 'autoLog',
    pane: 'logs',
    label: 'Записывать все новые сессии',
    hint: 'По умолчанию выключено; для одной вкладки запись включается в её меню или палитрой команд',
    keywords: 'лог log запись',
  },
  {
    id: 'stripAnsi',
    pane: 'logs',
    label: 'Убирать цвета и управляющие последовательности',
    hint: 'Читаемый текст вместо сырых ANSI-кодов',
    keywords: 'ansi escape',
  },
  {
    id: 'maxFileMib',
    pane: 'logs',
    label: 'Максимальный размер файла',
    hint: '1–1024 МиБ; затем начинается новый файл',
    keywords: 'ротация rotation мегабайт',
  },
  {
    id: 'keepFiles',
    pane: 'logs',
    label: 'Хранить файлов на сессию',
    hint: '1–100; самые старые удаляются',
    keywords: 'хранение retention',
  },
  {
    id: 'logFiles',
    pane: 'logs',
    label: 'Файлы журналов',
    hint: 'Записанные журналы сессий: экспорт копии и удаление',
    keywords: 'логи экспорт удалить',
  },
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
    ...staticEntries(),
    ...MONITORS.map((m): SettingEntry => ({
      id: `interval:${m.id}`,
      pane: 'monitoring',
      label: t(m.label),
      hint: t(m.hint),
      keywords: 'интервал опрос обновление interval',
    })),
    ...Object.entries(THRESHOLD_ROW_LABELS).map(([id, key]): SettingEntry => ({
      id: `threshold:${id}`,
      pane: 'monitoring',
      label: `${t('perf.th.title')}: ${t(key)}`,
      hint: id === 'load' ? t('perf.th.loadHint') : undefined,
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

/** Where a hit matched: its name, its description, or only other words. */
export type SettingMatch = 'label' | 'hint' | 'other';

export interface SettingHit extends SettingEntry {
  match: SettingMatch;
}

/**
 * The settings `query` names: every word must be in the label, the
 * description, the keywords or the pane's name. Labels that start with the
 * query come first, then labels that hold it, then descriptions that hold
 * it, then the rest — settings before commands' shortcuts; at most `limit`.
 */
export function searchSettings(query: string, index = settingsIndex(), limit = 40): SettingHit[] {
  const q = norm(query.trim());
  if (!q) return [];
  const words = q.split(/\s+/);
  const scored: { e: SettingHit; score: number }[] = [];
  for (const e of index) {
    const label = norm(e.label);
    const hint = norm(e.hint ?? '');
    const hay = `${label} ${hint} ${norm(e.keywords ?? '')} ${norm(paneLabel(e.pane))}`;
    if (!words.every((w) => hay.includes(w))) continue;
    const inLabel = label.includes(q) || words.every((w) => label.includes(w));
    const inHint =
      !inLabel && hint !== '' && (hint.includes(q) || words.some((w) => hint.includes(w)));
    // Settings before the shortcuts of commands named alike («Шрифт» before «Шрифт крупнее»).
    const score =
      (label.startsWith(q) ? 0 : inLabel ? 1 : inHint ? 2 : 3) + (e.pane === 'hotkeys' ? 4 : 0);
    scored.push({ e: { ...e, match: inLabel ? 'label' : inHint ? 'hint' : 'other' }, score });
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((s) => s.e);
}

/**
 * `text` cut into the parts the query's words match (`hit`) and the rest,
 * for highlighting a search hit; case and «ё» do not matter.
 */
export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const hay = norm(text);
  const words = norm(query.trim()).split(/\s+/).filter(Boolean);
  // A letter whose lower case is longer (rare) would shift the positions.
  if (words.length === 0 || hay.length !== text.length) return [{ text, hit: false }];
  const lit = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    for (let i = hay.indexOf(w); i !== -1; i = hay.indexOf(w, i + w.length)) {
      for (let j = i; j < i + w.length; j += 1) lit[j] = true;
    }
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const last = parts[parts.length - 1];
    if (last && last.hit === lit[i]) last.text += text[i];
    else parts.push({ text: text[i]!, hit: lit[i]! });
  }
  return parts;
}
