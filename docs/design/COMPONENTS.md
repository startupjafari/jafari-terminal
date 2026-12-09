# Компоненты и токены интерфейса (UI-рефакторинг v3, унификация v4)

Контракт дизайн-системы для всех разделов: какие токены есть, какие примитивы
брать и как ими пользоваться. Пути — от `apps/desktop/src/`. Если для задачи есть
примитив отсюда, своя реализация в `features/*` не пишется (ТЗ §35).

## Жёсткие правила

1. **Никаких захардкоженных цветов.** Только токены темы: `bg-background`,
   `bg-card`, `text-muted-foreground`, `text-destructive`, `bg-chart-1` и т. д.
   Запрещены `#hex`, `rgb()`/`oklch()` в компонентах, палитра Tailwind
   (`text-red-500`, `bg-zinc-800`), `text-white`/`bg-black`. Исключения:
   палитры xterm (`features/terminal/theme.ts`) и системная кнопка закрытия Windows.
2. **Никаких захардкоженных px.** Высоты, отступы, иконки и радиусы берутся из токенов
   (`h-(--h-toolbar)`, `size-(--icon)`, `gap-2`, `rounded-lg`), иначе ломаются плотность
   и `uiScale`. Нельзя `h-[34px]`, `text-[13px]`, `style={{ height: 40 }}`. Шкала
   Tailwind (`p-3`, `gap-2`, `h-6`) допустима: она считается от `--s-1` (4 px).
3. **Нет данных — это «—».** Пропуск никогда не показывается как `0`, `0 %` или
   пустая строка. Причина пишется рядом: «нет доступа к /proc», «Docker не отвечает».
   Это уже делают `MetricCard`, `UsageBar`, `ChartStat` и `formatPercent`.
4. **Опасное действие — только через `ConfirmOperation`.** Остановка, удаление,
   перезапуск и любое изменение на сервере проходят через `runConfirmed` или
   `ConfirmOperation` (`features/server/ConfirmOperation.tsx`). Диалог называет сервер,
   цель и последствия; на production подтверждение есть всегда. `confirmDestructive`
   из `app/confirm.ts` — это системный алерт для **локальных** действий приложения:
   удалить группу, закрыть вкладку, сбросить настройки.
5. **Цвет никогда не единственный сигнал.** Рядом с ним всегда форма (`StatusIndicator`),
   текст или `data-level` с подписью для скринридера.
6. **Компактность.** Элементы управления 32 px, строки 32 px, отступы панелей 12 px.
   Не нужны огромные карточки, тени внутри окна, декоративная анимация и
   центрирование таблиц ради симметрии.

## Унификация v4 (ADR-0037): одна высота области, равные доли, структурные состояния

1. **Одна высота контролов на область.** Две высоты на всё приложение:
   `--h-control` (= `--h-md`, 32 px; 40 в «обычной» плотности) — каждый контрол полосы,
   тулбара, шапки страницы и плашки, формы, подвала диалога; `--h-control-row`
   (= `--h-xs`, 24 px; 28) — контрол внутри строки таблицы, дерева, списка, заголовка
   карточки. Кит берёт её **без пропа `size`**: Button, `components/Button`, IconButton,
   Input/`TextInput`, SelectTrigger/`Choice`, SearchInput, SegmentedTabs, Tabs.
   Строка объявляет `<ControlSizeProvider size="sm">` (`shared/ui/control-size-context`)
   — и всё внутри неё 24 px. Провайдер уже стоит в: ячейках `DataTable`, `ListRow`,
   действиях `PanelSection`, `ChartCard` и `MetricCard`. Явный `size` и классы
   `h-6/h-7/h-8`, `py-*` на контролах полос — ошибка; `size` — только сознательное
   исключение.
2. **Полоса = контрол + 4 px сверху и снизу.** `--h-toolbar` и `--h-nav` =
   `--h-control` + 8 (40; 48 в «обычной» плотности): Toolbar, шапка `Panel`, подвал
   `Panel`, шапка `SectionPanel`, `PageHeader`, навигация разделов сервера. Контролы
   стоят по центру с равными полями в любой плотности. Верхняя полоса окна (`--h-header` 44) и строка состояния (`--h-status` 36) от плотности не зависят.
3. **Равные доли — `PanelGrid`** (`shared/ui/panel-grid`, внутри `PanelLayout`):
   `cols={1|2|3|4|'2x2'}` — 100 % / 50·50 / 33,33·3 / 25·4 / 2×2 с учётом промежутков.
   Узкое окно не даёт рядов «3 + 1» и «2 + 1»: раскладка целиком переходит на
   следующую симметричную ступень (4 → 2×2 → 1, 3 → 1, 2 → 1) чистым CSS, без
   замеров и скачка после первого кадра; колонка не уже `--panel-min-w` (280).
   `rows="fill"` (по умолчанию) — строки делят высоту, не ниже `--panel-min-h` (180),
   тесно — прокручивается сама сетка; `rows="auto"` — по содержимому (KPI над
   таблицей). Изменяемые мышью доли — `SplitPane`/`DetailsSplit`.
4. **Строки своих списков — `ListRow`** (`shared/ui/list-row`): высота
   `--table-row-height`, поля `--pad-x`, наведение `bg-accent`, выбранная — `bg-selection`
   во всю ширину, строки встык, контролы строки 24 px.
5. **Состояния** — структурные скелеты `shared/ui/skeletons` и правила
   `docs/design/STATES.md`: первая загрузка — скелет той же формы в той же плашке,
   обновление — данные остаются + тонкий индикатор; «ничего не найдено по фильтру» ≠
   «нет данных».
6. **Прокрутка.** Корень раздела — `flex min-h-0 flex-1 flex-col` (панель раздела в
   `ServerWorkspace` — flex-колонка, корень раздела её заполняет); раздел с плашками сам
   не прокручивается — прокручивается тело `Panel`, `DataTable`, редактор. Без
   `h-screen`, `100vh`, `max-w-*`/`w-[NNNpx]` на рабочих областях.
7. **Диалоги** (`components/Dialog`): шапка / прокручиваемое тело / подвал. Окно не
   прокручивается целиком: заголовок и кнопки ответа всегда видны (и при 1024×700).
   Кнопки подвала одной высоты (`--h-control`), главная — по правилу ОС.

## Токены

Файлы: `styles/tokens.css` (размеры), `styles/index.css` (цвета, движение),
`styles/desktop.css` (кегли по ОС, фокус, курсор).

### Цвета (утилиты Tailwind `bg-*`, `text-*`, `border-*`)

| Токен                                          | Для чего                                                  | Тёмная тема                                    |
| ---------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------- |
| `background`                                   | основной фон окна и рабочей области                       | `#0F1117`                                      |
| `sidebar`                                      | боковая панель                                            | `#151A23`                                      |
| `card`                                         | поверхность: карточки, панели, шапка таблицы              | `#191E28`                                      |
| `popover`                                      | приподнятые слои: меню, поповеры, диалоги                 | `#202735`                                      |
| `border`                                       | рамки и разделители                                       | `#2B3442`                                      |
| `input`                                        | рамка полей ввода; `bg-input/30` — фон поля в тёмной теме | `#465163`                                      |
| `foreground`                                   | основной текст                                            | `#E2E8F0`                                      |
| `muted-foreground`                             | второстепенный текст, подписи, шапка таблицы              | `#94A3B8`                                      |
| `subtle-foreground`                            | приглушённый текст третьего уровня (подсказки, «—»)       | `#8190A6`                                      |
| `primary` / `primary-foreground`               | акцент, активный элемент, фокус, ссылки                   | `#3B82F6`                                      |
| `accent`                                       | наведение на строку или пункт                             | `#232B3A`                                      |
| `selection`                                    | выделенные строки, нажатый переключатель                  | синий 18 %                                     |
| `muted`                                        | дорожки полос, скелетоны, фон иконки в пустом состоянии   | `#202735`                                      |
| `success` / `warning` / `destructive` / `info` | состояния                                                 | `#10B981` / `#F59E0B` / `#EF4444` / `#3B82F6`  |
| `chart-1…5`                                    | серии графиков                                            | синий, фиолетовый, зелёный, оранжевый, красный |
| `ring`                                         | кольцо фокуса (2 px, `desktop.css`)                       | `#3B82F6`                                      |
| `terminal`                                     | полотно терминала                                         | `#0F1117`                                      |

Контраст. В обеих темах основной, вторичный и приглушённый текст не ниже 4,5:1 на
`background`, `card` и `popover`. В светлой теме приглушённый текст даёт 4,7:1 на
белом. Кольцо фокуса — сплошное, 2 px, цветом `primary` (≥ 3:1 к фону в обеих темах).
Белый текст на `primary` даёт 3,7:1. Для полужирного текста кнопки это допустимо, но
мелкий обычный текст на заливке `primary` не ставить.

### Размеры (CSS-переменные; в классах — `h-(--h-toolbar)`)

| Токен                                 | Значение     | Для чего                                                                    |
| ------------------------------------- | ------------ | --------------------------------------------------------------------------- |
| `--h-header`                          | 44           | верхняя полоса окна, вкладки подключений, шапка боковой панели              |
| `--h-nav`                             | 40 (48*)     | навигация разделов активного подключения (`--h-control` + 8)                |
| `--h-toolbar`                         | 40 (48*)     | `Toolbar`, шапка и подвал `Panel`, `PageHeader` (`--h-control` + 8)         |
| `--h-control`                         | 32 (40*)     | v4: каждый контрол полосы, шапки, формы, подвала диалога                    |
| `--h-control-row`                     | 24 (28*)     | v4: контрол внутри строки таблицы, дерева, списка, заголовка карточки       |
| `--h-status`                          | 36           | строка состояния подключения и низ боковой панели                           |
| `--h-sidebar-row`                     | 34 (36*)     | строка дерева боковой панели                                                |
| `--h-table-header`                    | 34 (36*)     | шапка `DataTable`                                                           |
| `--h-md` / `--table-row-height`       | 32 (40*)     | кнопки, поля, строки списков и таблиц                                       |
| `--h-xs`                              | 24 (28*)     | мелкие кнопки тулбаров, бейджи, строка заголовка карточки                   |
| `--h-sm` / `--h-lg`                   | 28 / 40      | прочие шаги шкалы                                                           |
| `--control-sm/md/lg/xl`               | 24/32/32/40  | псевдонимы для кита: sm = `--h-control-row`, md/lg = `--h-control`          |
| `--sidebar-w/min/max`                 | 240/200/360  | ширина боковой панели                                                       |
| `--icon-sm` / `--icon` / `--icon-lg`  | 12 / 16 / 18 | шеврон и стрелка сортировки / обычная иконка / навигация и пустые состояния |
| `--r-sm`                              | 4            | только чипы, бейджи и вложенные пункты меню                                 |
| `--r-md` (`rounded-lg`)               | 6            | контролы: кнопки, поля, вкладки                                             |
| `--r-lg` (`rounded-xl`)               | 8            | поверхности: карточки, меню, диалоги                                        |
| `--s-1…--s-10`                        | 4…40         | отступы. Шкала Tailwind построена на них, `p-3` = 12 px                     |
| `--pad-x` / `--content-pad` / `--gap` | 12 / 16 / 16 | поля полосы / поля области / промежуток сетки                               |

\* — в «обычной» плотности (`data-density="comfortable"`). Верхняя полоса окна и строка
состояния от плотности не зависят; полосы с контролами (`--h-nav`, `--h-toolbar`) растут
вместе с контролом.

Типографика задаётся ролями `text-title`, `text-heading`, `text-body`, `text-label`,
`text-caption`, `text-mono`, `text-display`. Таблица кеглей — в `tokens.css`.
Технические значения пишутся `font-mono text-mono`, числа — `tabular-nums`.

### Движение

`--motion-micro` 120, `--motion-control` 150, `--motion-menu` 180, `--motion-exit`
150, `--motion-page` 160, `--motion-modal` 180, `--motion-panel` 200,
`--motion-large` 240 мс. Кривая — `--motion-ease`. Анимации только функциональные:
появление слоя, смена состояния, индикатор процесса. Декоративных нет;
`prefers-reduced-motion` учитывается глобально.

## Примитивы

Все примитивы лежат в `shared/ui/<имя>.tsx`. Обёртки приложения — в
`components/*`. Строки берутся из `shared/i18n` (`ui3.ds.*.ts`, ключи `ui.*`).

### Кнопки

- **Button** — `components/Button` (`Button`: `variant` primary|secondary|ghost|danger,
  `icon`, `busy`; `size` не ставится — высота области, см. «Унификация v4»). Кит
  `shared/ui/button` — тот же компонент с вариантами shadcn, по умолчанию `md`
  (`--h-control`, поля 12 px — как у `components/Button`).
- **IconButton** — `shared/ui/icon-button` (тот же экспорт есть в
  `components/Button`). Свойства: `label` (**обязательно**, это и `aria-label`, и
  текст подсказки), `icon`, `shortcut?` (показывается в подсказке), `side?`
  (bottom), `size?` (без пропа — высота области: 32 в полосе, 24 в строке), `variant?` (ghost), `pressed?` или `aria-pressed`
  (переключатель), `busy?`, плюс все свойства `<button>`. Подсказка настоящая (Radix):
  открывается и при фокусе с клавиатуры. Компонент работает без внешнего
  `TooltipProvider` и внутри `asChild`-триггеров меню и поповеров.
- **Spinner** — `components/Button` (`Spinner`), инлайн-индикатор 16 px. Для
  состояний экрана есть `LoadingState`.

### Поля и выбор

- **Input / Textarea / Select / Checkbox / ToggleSwitch (Switch)** — `shared/ui/*`.
  Высота — области (`--h-control`; в строке — `--h-control-row`), фокус 2 px.
  `components/Field` (`Field`, `TextInput`) — подпись, поле и ошибка; `Choice` и
  `TextInput` без `size` — той же высоты, что кнопки рядом.
- **SearchInput** — `shared/ui/search-input`. Свойства:
  - `value`, `onValueChange` — поле управляемое;
  - `placeholder?` — по умолчанию «Поиск»;
  - `shortcut?` — подсказка-клавиша, видна только у пустого поля;
  - `size?` — не ставится: высота области; подсказке-клавише отведено место, плейсхолдер
    под неё не заходит;
  - `onEscape?` — вызывается вторым Esc, когда поле уже пустое;
  - `inputRef?` — `RefObject` поля;
  - `className` — ширина обёртки.

  Поведение: лупа слева; крестик «Очистить поиск» виден, пока есть текст; первый Esc
  очищает поле и не всплывает. Заменяет девять самописных полей с лупой и
  `features/settings/controls.tsx` `SearchField`.

- **Tabs** (`shared/ui/tabs`) — вкладки внутри страницы. **SegmentedTabs**
  (`shared/ui/segmented-tabs`) — переключатель режима (2–5 вариантов). v4: весь ряд —
  один контрол полосы ровно `--h-control` (в строке — `--h-control-row`), скругление
  контрола, дорожка 2 px; встают в линию с кнопками и полями тулбара. Проп `compact`
  у SegmentedTabs устарел и ни на что не влияет. **Choice**
  (`components/Choice`) — выбор варианта в форме.
- **Dropdown** — `shared/ui/dropdown-menu`; кнопка с меню — `components/Menu`
  (`MenuButton`, пункты `MenuEntry`). **ContextMenu** — `app/contextMenu.ts` (`CtxItem`,
  `openContextMenuFromPointer/Key`); в таблице — свойство `contextMenu` у `DataTable`.
- **Tooltip** — `shared/ui/tooltip`. `TooltipProvider` смонтирован в `AppShell`.
  Обрезанному тексту подсказку даёт `titleIfTruncated` (`shared/lib/utils`) на
  `onMouseEnter`.

### Панели и раскладка

- **Toolbar** — `shared/ui/toolbar`. Это `role="toolbar"`: высота `--h-toolbar`,
  поля `--pad-x`, нижняя линия (`bordered={false}` её убирает), без переноса строк и
  прокрутки. Обязательное свойство — `label`. ←/→ переходят между кнопками,
  Home/End — к первой и последней.
  - **ToolbarGroup** — связанные контролы, `role="group"`.
  - **ToolbarSeparator** — вертикальная линия.
  - **ToolbarSpacer** — прижимает следующие элементы вправо.
  - **ToolbarActions** — ряд кнопок, который не обрезается. Принимает
    `actions: ToolbarAction[]` и `align?: 'start' | 'end'`. Что не влезло, начиная с
    конца, уходит в меню «…» («Ещё действия»). Поля `ToolbarAction`:
    - `id`, `label`, `icon?`, `onSelect`;
    - `disabled?`, `busy?`, `pressed?`;
    - `iconOnly?` — рисовать как `IconButton`;
    - `variant?` — secondary по умолчанию; `danger` красит и пункт меню;
    - `shortcut?`;
    - `separatorBefore?` — начать новую группу;
    - `pinned?` — никогда не уходит в «…»; ставьте первым.

    Ширины кнопок меряются один раз на набор действий, дальше отслеживается только
    ширина контейнера. Обычная раскладка: `[SearchInput][ToolbarGroup фильтры]
[ToolbarActions align="end"]`.
- **SplitPane** — `shared/ui/split-pane`. Свойства:
  - `direction`: `horizontal` — панели рядом, `vertical` — друг над другом;
  - `children: [первая, вторая]`;
  - `defaultSize` — px основной панели;
  - `primary?` — `first` или `second`: у какой панели фиксированный размер;
  - `minSize?` (120), `maxSize?`, `minOtherSize?` (120);
  - `id?` — размер запоминается в `localStorage` под ключом
    `jafari-terminal.split.<id>`;
  - `label?`, `onSizeChange?`, `firstClassName?` и `secondClassName?`. Если панель —
    колонка, передайте `flex flex-col`.

  Разделитель — `role="separator"` со значениями `aria-value*`. Его можно тянуть
  мышью. С клавиатуры: стрелки по 16 px (с Shift — по 64), Home/End — минимум и
  максимум, Enter или двойной щелчок — размер по умолчанию. Размер привязан к сетке
  4 px и не даёт второй панели стать уже `minOtherSize`. Заменяет локальные сплиттеры
  в `HybridPanes`, `SftpTab`, `SnippetsPane`, `PaneTree`. `features/sidebar/Splitter`
  остаётся для боковых панелей окна: это край, а не две панели.

- **PanelGrid** — `shared/ui/panel-grid`, равные доли плашек (см. «Унификация v4»).
- **PageHeader** — `components/PageHeader`, высота `--h-toolbar`. **SectionPanel** и
  **Card** — `shared/ui/section-panel` и `shared/ui/card`; у `SectionPanel`, `ChartCard`,
  `MetricCard` те же поверхность (`bg-card`, кольцо 1 px, `--r-lg`) и поля, что у `Panel`.
- **Dialog** — `components/Dialog` (`Dialog`, `DialogActions`) для вопросов с
  содержимым: поля, предпросмотр, флажки. Тело (`data-slot="dialog-body"`)
  прокручивается, шапка и подвал (`footer`) — нет; кнопки ответа передавайте в `footer`
  (у формы — `submit` + `form`), иначе они уедут вместе с телом. **ConfirmDialog**:
  - для действий на сервере — `features/server/ConfirmOperation.tsx`
    (`runConfirmed`);
  - для локального «да/нет» — `app/confirm.ts` (`confirmDestructive`,
    `confirmAction`): это системный алерт.

  Своих модалок подтверждения не делать.

- **Notification** — тосты `components/Toasts` (sonner) и `app/notify.ts`.

### Статусы и значения

- **StatusIndicator** — `shared/ui/status-indicator`. Свойства:
  - `status`: `ok` | `warning` | `error` | `unknown` | `connecting` | `stopped`;
  - `label?` — видимый текст;
  - `title?` — подсказка и доступное имя, когда подписи нет;
  - `tone?` — окрасить подпись цветом состояния.

  Метка 8 px. У каждого состояния своя форма: круг — ok, ромб — warning, квадрат —
  error, пустой круг — unknown, пульсирующее кольцо — connecting, пустой квадрат —
  stopped. Без подписи метка — `role="img"` с именем состояния
  (`statusLabel(status)`). Заменяет 21 самописную точку и 10 карт тонов.

- **UsageBar** — `shared/ui/usage-bar`, это `role="meter"`. Свойства:
  - `value: number | null` — доля 0..1; `null` — неизвестно;
  - `label` — доступное имя;
  - `thresholds?` — `[0.7, 0.9]` по умолчанию, как `WARN_PCT`/`CRIT_PCT` в
    `features/metrics/format.ts`;
  - `showValue?` — процент фиксированной ширины;
  - `valueText?` — например «12 / 32 ГБ»;
  - `variant?`: `block` (6 px) или `inline` (4 px, для ячейки таблицы).

  Неизвестное значение рисуется штрихованной пустой дорожкой с «—», и скринридер
  читает «нет данных». Уровень лежит в `data-level`. Помощники: `usageLevel`,
  `formatPercent`, `USAGE_THRESHOLDS`.

- **ProgressBar** — там же, это `role="progressbar"`. Свойства: `value` (0..1 или
  `null` — неопределённый ход), `label`, `valueText?`, `tone?`. Для передач,
  загрузок образов и сканирования.
- **MetricCard** — `shared/ui/metric-card`. Свойства:
  - `label`;
  - `value: number | string | null` — пропуск показывается как «—», а `0` остаётся `0`;
  - `unit?` — скрывается у «—»;
  - `format?`, `secondary?` (строка контекста или причина «—»), `icon?`;
  - `tone?`: default | success | warning | danger;
  - `sparkline?` — слот до 24 px;
  - `action?`;
  - `valueChars?` (6) — ширина значения, чтобы живые цифры не прыгали;
  - `onClick?` — карточка становится кнопкой; тогда в `action` не кладите кнопки.

  Плитки кладутся в сетку
  `grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2`.

- **ChartCard** — `shared/ui/chart-card`. Свойства:
  - `title`, `unit?`;
  - `legend?` — набор `ChartStat`;
  - `actions?`;
  - `children` — сам график;
  - `bodyClassName?` — минимум тела по умолчанию `min-h-30` (≈ 120 px).

  Тело — `relative flex-1`, график заполняет его целиком (`h-full w-full`) без
  мёртвого места. Высота не фиксируется: карточки в одной строке сетки
  растягиваются вместе. Библиотеки графиков нет: `TimeChart` и `Sparkline` из
  `features/metrics` вставляются как есть. **ChartStat** (`label`, `value`, `unit?`,
  `swatch?`) — пункт легенды «тек./мин./макс.»; пропуск показывается как «—».

### Состояния экрана

- **EmptyState** — `shared/ui/empty-state`. Свойства:
  - `icon?`, `title`, `description?`;
  - `action?` или `actions?`;
  - `fill?` — по умолчанию `true`: занимает свободную высоту колонки и центрируется;
    `false` — только своя высота;
  - `bordered?` — пунктирная рамка, например для зоны сброса.

  Блок компактный: иконка 18 px в круге 32 px, поля 16/24 px. Огромных пустот нет.

- **ErrorState** — `shared/ui/error-state`, `role="alert"`. Свойства:
  - `title?` — по умолчанию «Не удалось загрузить данные»;
  - `message?`;
  - `details?` — технический текст под «Технические подробности», его можно выделить;
  - `onRetry?`, `retrying?`, `retryLabel?`;
  - `actions?`;
  - `variant?`: `block` — по центру панели; `inline` — строка в карточке или над
    списком.

  Заменяет `LoadError`, `ErrorPanel`, `Failed`, `FailureBox` и `ErrorLine` из разделов.

- **LoadingState** — `shared/ui/loading-state`, `role="status"`. Свойства: `label?`
  («Загрузка…») и `variant?`:
  - `inline` — спиннер и текст в строку;
  - `block` — то же по центру панели;
  - `rows` — строки-скелетоны высотой строки таблицы; число строк задаёт `rows?`.

  Есть ещё `Skeleton` (`shared/ui/skeleton`) и `ListSkeleton` (`components`).

### Успех команды ≠ найденные проблемы

Шаг, чья команда выполнилась, может найти проблему на сервере (ошибки в журнале, не
запущенный контейнер, закрытый порт). Это **два сигнала**, никогда не один цвет
(ADR-0038):

- **исход команды** — `RunStatus` / `RUN_MARK` (`features/automation/runParts.tsx`):
  `StatusIndicator` с формой и словом («успешно», «с ошибками», «выполняется»,
  «остановлен»), подпись в тоне состояния;
- **найденные проблемы** — рядом, отдельной меткой `WarningsMark`: треугольник
  `TriangleAlert` в `text-warning`, текст «N предупреждений» в
  `text-warning-foreground dark:text-warning` (в светлой теме — тёмный текст на светлом
  фоне, жёлтым только значок); в ячейке таблицы — только число, слова в `title` и
  доступном имени. Находка шага — `FindingBadge` (`variant="warning"`, справочная —
  `info`). Предупреждения считает `runsDiagnostics.ts` — чистое представление поверх
  фактов шага и ожиданий сценария; статус запуска и логика условий не меняются.

Где применяется: шапка результатов запуска и заголовки серверов (`RunProgress`), колонка
«Состояние» истории (`RunsList`), «Последний запуск» в списке сценариев (`pageList`), сводка
и «Запуски сценария» в подробностях (`pageDetails`), последний запуск в строке сценария
раздела сервера (`serverRunbooks`). Свой значок/цвет для успеха с предупреждениями не
заводится: зелёный «успешно» остаётся зелёным, жёлтая метка стоит рядом.

## Плашки, иерархия кнопок, панели подробностей (решение владельца, ADR-0035 §8)

Владелец посмотрел живое приложение и задал три правила для всех экранов.

### 1. Плашки с отступами

Каждая рабочая область раздела — таблица, список, панель подробностей, инспектор, форма,
график, вывод команды — лежит на **плашке**: `Panel` из `shared/ui/panel.tsx`
(`rounded-xl bg-card ring-1 ring-border`). Образец — «Все серверы»: таблица на карточке с
полями вокруг.

- Плашки стоят в `PanelLayout` (поля `--panel-inset` = 12 px от краёв рабочей области,
  промежуток `--panel-gap` = 12 px между плашками). Ничего не прижимается к краю окна или к
  панели навигации, кроме полос навигации раздела (вкладки Docker, переключатели раздела) —
  они остаются полосой во всю ширину над `PanelLayout`.
- Две плашки рядом с изменяемой границей — `SplitPane gap` (вместо линии — промежуток
  12 px, ручка видна при наведении и фокусе).
- Шапка плашки: `title` (+ `description` — счётчик или пояснение) слева, `actions` справа;
  поиск и фильтры — `toolbar` под шапкой; итоги — `footer`.
- Таблица в плашке — во всю ширину тела (`padded` не ставить), `DataTable` получает фон
  карточки сам. Сведения и формы — `padded scroll`.
- Плашку в плашку не вкладывать: внутри — `PanelSection` (подзаголовок + содержимое).

### 2. Иерархия кнопок

| Уровень         | Как                                                                      | Когда                                                                                                |
| --------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Главная         | `Button variant="primary"` (залитая синяя), иконка + текст               | ОДНА на плашку/панель: «Подключить», «+ Сервер», «Отправить», «Сохранить», «Запустить», «Применить»  |
| Второстепенная  | `Button variant="secondary"` (с рамкой), иконка + текст                  | частые действия рядом с главной: «Открыть SFTP», «Изменить», «Журнал», «Обновить» с текстом          |
| Третьестепенная | `IconButton` (ghost) с подсказкой, или пункт меню «…»                    | редкие и служебные: копировать, свернуть, обновить иконкой, остальное — в «…»                        |
| Опасная         | `variant="danger"` (красный тон, не заливка), всегда через подтверждение | «Удалить», «Остановить», «Kill», «Очистить». Залитая красная — только кнопка подтверждения в диалоге |

- Порядок слева направо: главная → второстепенные → третьестепенные → «…».
  Опасные — отдельно, после разделителя или в «…».
- Один размер на ряд: в шапке плашки и в тулбаре — `size="sm"` (24/28 px), в диалогах и
  формах — `md` (32 px). Не смешивать размеры в одном ряду.
- В `ToolbarActions` главное действие — `{ variant: 'primary', pinned: true }` (не
  уходит в «…»), второстепенные с текстом, третьестепенные `iconOnly`.
- Кнопки не переносить на вторую строку и не обрезать: что не помещается — в «…».

### 3. Панели подробностей — по выбору

Инспектор, «Сведения о контейнере/службе/правиле/пользователе» и подобные панели
показываются, **только когда что-то выбрано**, и исчезают, когда выбор пуст. Кнопок
«Показать/скрыть панель» нет. Ширина панели запоминается (`SplitPane id`), её состояние
«открыта» — нет: оно следует выбору. Пустая панель «Выберите …» не показывается.

- Раскладка — `DetailsSplit` из `shared/ui/details-split.tsx`: `SplitPane gap`, который
  смонтирован всегда; без выбора разделитель и пустая вторая панель скрыты, список занимает
  всё место. Так таблица не пересоздаётся при выборе строки (прокрутка, фокус и окно
  виртуализации сохраняются). Не писать `{selected && <SplitPane …>}`.
- Снять выбор: Esc в таблице (`DataTable`; фокус остаётся на строке, без выбора Esc уходит
  дальше — диалогу или панели), Ctrl/⌘+щелчок по выбранной строке или ✕ в шапке панели
  подробностей — она снимает выбор, а не прячет панель.

Боковая панель приложения не скрывается никогда (кнопки сворачивания нет).

### 4. Контекстные меню

На Windows и Linux меню по правому щелчку рисуются в окне (`ContextMenuHost`, тёмная тема),
на macOS — системные. На Linux WebKitGTK присылает `contextmenu` при нажатии кнопки, поэтому
меню открывается после её отпускания: достаточно щелчка, отпускание не выбирает пункт.

## DataTable — рецепт

`components/DataTable` — единственная таблица приложения. Что в ней есть:

- сортировка по шапке;
- изменение ширины колонок (двойной щелчок по краю подгоняет ширину под содержимое);
- скрытие необязательных колонок (контекстное меню шапки);
- виртуализация строк;
- выделение как в файловом менеджере;
- клавиатура и type-to-find;
- контекстное меню строк;
- запоминание вида под `tableId`.

```tsx
const columns: DataTableColumn<Container>[] = [
  // Главная колонка: растёт, но не больше maxWidth; закреплена слева.
  { id: 'name', header: t('docker.name'), width: 220, grow: true, maxWidth: 420, pinned: true,
    cell: (c) => c.name, sortValue: (c) => c.name },
  // Вторая текстовая колонка тоже растёт, вдвое медленнее.
  { id: 'image', header: t('docker.image'), width: 200, grow: 0.5, maxWidth: 360,
    cell: (c) => c.image, sortValue: (c) => c.image },
  { id: 'state', header: t('docker.state'), width: 120,
    cell: (c) => <StatusIndicator status={stateOf(c)} label={c.status} />,
    sortValue: (c) => c.state, filterValue: (c) => c.status },
  // Число: align end — вправо, tabular-nums.
  { id: 'cpu', header: 'CPU', width: 72, align: 'end', descFirst: true,
    cell: (c) => formatPercent(c.cpu), sortValue: (c) => c.cpu },
  { id: 'mem', header: t('docker.mem'), width: 140,
    cell: (c) => <UsageBar variant="inline" label={t('docker.mem')} value={c.memShare} showValue />,
    sortValue: (c) => c.memShare },
];

<Toolbar label={t('docker.containers')}>
  <SearchInput value={q} onValueChange={setQ} className="w-56" />
  <ToolbarActions align="end" actions={actions} />
</Toolbar>
<DataTable
  label={t('docker.containers')}
  tableId="docker.containers"
  rows={containers}            // обновление с теми же id сохраняет выделение и прокрутку
  columns={columns}            // массив стабильный (useMemo / вне компонента)
  getRowId={(c) => c.id}
  filterText={q}
  groupBy={byProject}          // стабильная функция: (c) => c.project ? { id, label } : null
  loading={query.isLoading}
  error={query.error ? errorText(query.error) : null}
  onRetry={query.refetch}
  empty={<EmptyState icon={<Box />} title={t('docker.noContainers')} />}
  contextMenu={(rows) => menuFor(rows)}
  onActivate={(rows) => open(rows[0])}
  className="min-h-0 flex-1"
/>
```

### Ширины колонок: как не получить «первая колонка на 60–80 %»

- `width` — ширина по умолчанию (flex-basis), её задают всем колонкам.
- `grow: true | number` — колонка делит свободную ширину по весу (`true` = 1).
  Растущих колонок может быть несколько.
- `maxWidth` — предел роста, перетаскивания и подгонки. **Без `maxWidth` растущая
  колонка останавливается на `max(3 × width, 480)`**. Свободная ширина сверх
  пределов остаётся пустой справа: строка по-прежнему подсвечивается на всю ширину.
- Ширина, которую задал пользователь, не ограничивается этим пределом (только явным
  `maxWidth`) и не растёт.
- Числовые колонки (`align: 'end'`) не растут.
- Типичный рецепт: имя — `grow: true, maxWidth: 360–480`; второй длинный текст
  (образ, путь, команда) — `grow: 0.5–1`; остальные колонки без `grow`.

### Остальные свойства

- `pinned: true` — колонка прилипает к левому краю при горизонтальной прокрутке.
  Закрепляйте только ведущие колонки. Фон закреплённой ячейки — `--dt-bg`
  (`background` по умолчанию); таблице на карточке нужен
  `className="[--dt-bg:var(--card)]"`.
- `loading` — без строк показываются скелетоны под шапкой. При обновлении строки
  остаются, а по нижнему краю шапки бежит тонкая полоса: без мерцания.
- `error`, `errorDetails`, `onRetry`:
  - без строк ошибка встаёт в тело (`ErrorState`);
  - если строки есть (не удалось обновить), под шапкой появляется строка-ошибка, а
    данные остаются.
- `empty` — пустое тело. По умолчанию это компактный `EmptyState` «Нет данных».
- `filterText` — встроенный быстрый фильтр, **выбран вместо фильтрации у
  потребителя**. Каждое слово запроса должно найтись хотя бы в одной колонке: в
  `filterValue`, а если его нет — в `sortValue`. Регистр не учитывается. Текст
  хранит потребитель (`SearchInput` в тулбаре). Сложные фильтры (по состоянию,
  по типу) потребитель по-прежнему делает сам: передаёт уже отфильтрованный `rows`.
- `groupBy: (row) => { id, label, sortKey? } | null`:
  - строки собираются под сворачиваемыми заголовками групп (шеврон, подпись,
    число строк);
  - сортировка действует внутри каждой группы;
  - группы упорядочены по `sortKey ?? id`;
  - строки без группы идут первыми;
  - свёрнутые группы запоминаются под `tableId`;
  - выделение и клавиатура видят только развёрнутые строки;
  - виртуализация работает: заголовки — такие же строки фиксированной высоты;
  - заголовок группы — кнопка с `aria-expanded`, достижима по Tab.

  Функцию держите стабильной (`useCallback` или вне компонента).

- Обрезанные ячейки сами получают подсказку с полным текстом при наведении, если у
  колонки нет `cellTitle`. Обрезка проверяется только на `mouseenter`, это дёшево.
- Шапка — `--h-table-header`, строка — `--table-row-height`. Горизонтальная прокрутка
  только внутри таблицы: дайте ей `min-h-0 flex-1` в колонке-родителе.

## Где ещё захардкожено (аудит для волны B)

Аудит снят на базе ветки `ui3/ds` (08.12). Каждая волна B правит свою область и
заменяет самописное на примитивы выше.

### Самописные примитивы

- **Сплиттеры → `SplitPane`.** `features/server/HybridPanes.tsx`:31–162 (`dragHandle`,
  две ручки), `features/files/SftpTab.tsx`:161–233 (`dragSplit`/`nudgeSplit`),
  `features/snippets/SnippetsPane.tsx`:529–578 (`ResizeHandle`),
  `features/workspace/PaneTree.tsx`:169–210 (без клавиатуры и `aria-value*`).
- **Полосы → `UsageBar`/`ProgressBar`.**
  - `features/server/system/ui.tsx`:92 — `Meter`, его же используют
    `StorageSection` 234/247;
  - `features/server/OverviewLive.tsx`:357–377 — ядра CPU;
  - `features/server/OverviewLive.tsx`:449–463 — диски;
  - `features/home/RecentServers.tsx`:180;
  - `features/files/TransferList.tsx`:126;
  - `features/server/net/HttpResponseView.tsx`:146;
  - `features/server/system/StorageSection.tsx`:580 и 970.
- **Точки состояния → `StatusIndicator`.**
  - home — `RecentServers` 109;
  - connections — `TunnelsView` 131, 292;
  - sidebar — `SidebarTree` 444;
  - servers — `Inspector` 290, `ServersView` 63;
  - server — `OverviewLive` 282, `k8s/columns` 32, `perf/ThresholdSettings` 81,
    `logs/SourcePicker` 324, `logs/LogsSection` 191 и 423, `docker/ComposeTab` 225,
    `docker/ContainersTab` 286, `net/NetOverviewView` 152, `system/ui` 85;
  - workspace — `TabBar` 597;
  - layouts — `StatusBar` 292, 339, 554.

  Карты тонов, которые сводятся к `Status`: `SidebarTree` `TONE`,
  `TunnelsView` `TUNNEL_STATE`, `connections/status.ts` `SESSION_DOT`,
  `metrics/chips.ts` `TONE_BG`, `k8s/kinds.ts` `HEALTH_TONE`, `docker/model.ts`
  `TONE_DOT`, `system/ui.tsx` `DOT`, `TabBar` `STATE_DOT`, `StatusBar` `DOT`,
  `logs/LogsSection` `statusDot()`.

- **Плитки и графики → `MetricCard`/`ChartCard`.** `features/home/HomeView.tsx`:93
  `Kpi`; `features/server/OverviewLive.tsx`:264 `Tile` (8 штук), :306 `ChartPanel`,
  :385 `PanelBox`; `features/metrics/MetricPopover.tsx`:38; оболочки карточек в
  `system/ui.tsx`:137 `Panel`, `OverviewSection.tsx`:173, `docker/CleanupTab.tsx`:207.
- **Пустые, ошибки и загрузка → `EmptyState`/`ErrorState`/`LoadingState`.**
  Локальные копии:
  - `features/files/FilePanel.tsx`:615 `PanelHint` (11 мест);
  - `k8s/Details.tsx`:123 `Loading`, :133 `Failed`;
  - `net/parts.tsx`:30 `LoadError`, :49 `FailureBox`;
  - `docker/shared.tsx`:106 `LoadError`;
  - `sysadmin/common.tsx`:104 `ErrorPanel`, :167 `Notice`;
  - `system/ui.tsx`:33 `ErrorLine`, :46 `Note`.

  Ещё около 60 инлайн-абзацев «Загрузка…», «Ничего не найдено» и ошибок. Больше
  всего в `server/git/*`, `server/db/*`, `server/k8s/*`, `OverviewLive`,
  `sysadmin/PackagesSection`, `files/editor/TextEditor`. Сырые `Loader2 animate-spin` —
  в `files/*`, `k8s/Details`, `terminal/SessionBanner`, `automation/parts`; в
  `workspace/TabBar`:620 — CSS-спиннер.

- **Поиск → `SearchInput`.**
  - `snippets/SnippetsPane` 356;
  - `palette/QuickPick` 92 (сырой `<input>` `h-10`);
  - `sidebar/Sidebar` 480;
  - `servers/ServersView` 180;
  - `shortcuts/ShortcutsDialog` 55;
  - `server/k8s/ResourcePane` 310;
  - `server/net/NetPortsView` 150;
  - `server/system/ServicesSection` 193;
  - `server/system/ProcessesSection` 288;
  - `settings/controls.tsx` 151 `SearchField`;
  - `type="search"` без иконки: `logs/LogsSection` 288, `logs/SourcePicker` 263,
    `docker/ContainersTab` 431, `docker/VolumesTab` 176, `docker/ImagesTab` 182,
    `docker/NetworksTab` 192, `sysadmin/PackagesSection` 165.
- **Тулбары → `Toolbar`.** Два соперничающих `Toolbar`: `server/system/ui.tsx`:12 и
  `server/sysadmin/common.tsx`:145. Около 70 полос задают высоту восемью разными
  способами (`h-(--bar-height)`, `h-(--h-md)`, `h-8`, `h-9`, только `py-*`):
  - `server/git/GitSection` — 8 полос;
  - `server/db/*` — 10;
  - `server/docker/*` — 7: `DockerSection` 93, `ContainersTab` 427, `VolumesTab` 172,
    `ImagesTab` 178, `NetworksTab` 188, `ComposeTab` 285, `CleanupTab` 84;
  - `server/logs/*` — 5;
  - `server/k8s/*` — 5.

### Цвета

Палитры Tailwind (`red-500` и т. п.) в коде нет. Осталось:

- `features/connections/GroupDialog.tsx`:10–18 и `features/workspace/TabBar.tsx`:86–94 —
  одни и те же девять hex-цветов групп, продублированы.
- `features/settings/AppearancePane.tsx`:141–154 — `oklch()` в превью темы, копия
  токенов.
- `features/terminal/SearchBar.tsx`:11–14 — hex подсветки поиска xterm (допустимо, как
  тема xterm).
- `layouts/CaptionButtons.tsx`:64 — `#c42b1c` у кнопки закрытия Windows
  (системный цвет, допустимо).
- `app/accent.ts`:118–142 — `oklch()` поверхностей, частично копия токенов.
- `text-white`: `features/server/environment.tsx`:24 и
  `features/server/logs/format.ts`:12. Их нужно заменить на
  `text-primary-foreground` или токен состояния.

### Пиксели

- Кегли `text-[10–15px]` (26 мест):
  - `settings/SettingsView` 3, `settings/LogsSection` 4, `settings/AppearancePane` 3,
    `settings/KnownHostsSection` 2, `settings/HotkeysSection` 1;
  - `layouts/StatusBar` 7;
  - `server/logs/LogsSection`, `docker/ComposeTab`, `db/ResultTable`,
    `metrics/StatusChips`, `smartviz/SmartVizSettings`, `connections/TunnelRoute`,
    `app/CloseConfirm` — по 1.

  Нужно заменить на роли `text-caption`, `text-body` и т. д.

- Высоты `h-8`/`h-9`/`h-10`/`min-h-14` у полос и строк:
  - `palette/QuickPick` 123;
  - `server/OverviewLive` 359;
  - `settings/HotkeysSection` 143, `settings/LogsSection` 134, `settings/SettingsView`
    124;
  - `workspace/WorkspaceMenu` 89;
  - `servers/Inspector` 92;
  - `server/db/DbViews` 862.
- `[px]`-размеры:
  - `system/ArchiveMenu` `h-[420px]`;
  - `system/ProcessesSection` `min-w-[340px]`/`max-w-[560px]`;
  - `system/ServicesSection` `min-w-[360px]`/`max-w-[640px]`;
  - `logs/LogView` `w-[84px]` и `ROW_H = 20`;
  - `files/editor/TextEditor` `h-[min(70vh,720px)]`.
- Числовые `style`:
  - `certs/FileViewer` 78, `certs/KeystoreView` 256, `certs/TlsTab` 111 —
    `40 + rows*24`;
  - `StorageSection` 294 и `ProcessesSection` 410 — отступ дерева, нужен
    `--indent`;
  - `server/hybrid.ts` 6 и `HybridPanes` 23 — размеры по умолчанию для
    `SplitPane defaultSize`.
- Ширины сплитов в процентах (`w-[38–44%]`) в `ProcessesSection`, `ServicesSection`,
  `DbViews`, `GitSection`, `certs/FilesTab` → `SplitPane`.
