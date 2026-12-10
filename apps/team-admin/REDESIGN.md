# Team admin redesign — rules for screens

The console is built on the StudentHub design system (tokens `src/styles/index.css`, kit `src/ui`,
shell `src/app/shell.tsx`, page components `src/components`). Reference screen: `src/screens/groups.tsx`.
The owner's rule: **everything is symmetric and even; free space is spread over the whole area.**

## 1. How a screen is composed

```tsx
<Page title subtitle actions={<Button>…</Button>} tabs={<SegmentedTabs …/>}>
  <StatGrid>…MetricTile × N…</StatGrid>            {/* optional KPI row */}
  <PendingChangesNotice /> / <Alert />              {/* optional notices */}
  <Toolbar actions={<ToolbarCount>…</ToolbarCount>}> {/* search first, then filters */}
    <SearchInput className="w-80 max-w-full" … /> <Select …/>
  </Toolbar>
  <QueryView query={q} isEmpty={…} empty={<EmptyState bordered …/>}>
    {(data) => <DataTable fill … /> /* or <PanelGrid fill> / <SplitView fill> */}
  </QueryView>
  <FormDialog …><FormGrid><Field/>…</FormGrid></FormDialog>  <ConfirmDialog …/>
</Page>
```

Same order on every screen. Never write a page wrapper, header, gutter or `max-w-*` by hand.

## 2. Layout rules (do / don't)

- **Width**: one policy — the content column is fluid, `--page-gutter` 24 px on all four sides,
  capped at `--page-max` 1600 px and centred beyond. `Page` does it. Don't narrow a page
  (`max-w-2xl` forms hugging the left edge are the bug this redesign removes).
- **Gaps**: `--page-gap` 24 px between page blocks (Page sets it), `--panel-gap` 16 px between
  cards of a grid, 16 px inside cards (`p-4`), 16 px between form fields, 8 px between controls of
  a row (`gap-2`). Use only 4/8/12/16/24 px steps (`gap-1/2/3/4/6`).
- **Equal cards**: cards side by side go into `PanelGrid` / `StatGrid` / `SplitView` — never
  `flex` with hand widths, never `grid-cols-[auto-fill…]` (it leaves a blank tail). Rows are balanced
  (8 → 4+4, 6 → 3+3, 5 → 3+2); pick a count that divides evenly where you can. Cards are `h-full`
  (`SectionPanel`, `MetricTile` already are): one row = one height.
- **Splits**: equal halves (`SplitView`), or the one allowed ratio `2:1` / `1:2`.
- **Fill**: the last block of a page reaches the bottom gutter: `fill` on `DataTable`,
  `PanelGrid`, `SplitView`; `EmptyState` / `ErrorState` / `QueryView` states do it themselves. A
  settings page is `PanelGrid columns={2}` of `SectionPanel`s, not one narrow column.
- **Forms**: fields in `FormGrid` (2 equal columns, collapses by container width); full-row field
  `className="col-span-full"`. Dialog width by content: `size="md"` one column, `"lg"` two
  columns, `"xl"` tables/wizards. Footer buttons come from `FormDialog` (right, equal height).
- **Controls**: everything in a toolbar/header/form is 40 px (`lg`, the default — don't pass
  `size`). Inside table rows 32 px comes from DataTable's `ControlSizeProvider`. Filters have a fixed
  width (`w-48`/`w-56`), search `w-80 max-w-full`.
- **Tables**: always `DataTable`; numbers `numeric: true` (right, tabular-nums); actions column
  `actions: true` last; fixed widths via `className: 'w-36'`; sortable via `sortValue`. A table must
  fit 1024 px without sideways scroll: merge secondary data into a second line of a cell
  (`text-xs text-muted-foreground`) instead of adding columns. Dates/durations `whitespace-nowrap`.
- **States**: loading / error / empty come from `QueryView` and replace the content in the same
  box; tiles and toolbar stay rendered (`MetricTile loading`). Filtered-to-nothing is
  `DataTable empty={<EmptyState kind="filtered" onResetFilter/>}`.
- **Text**: RU is ~30 % longer. No `truncate` on titles, buttons, labels; let subtitles wrap
  (`text-pretty`). Truncate only data values, with `onMouseEnter={titleIfTruncated}`.
- **Type**: page title `text-lg font-bold` in the compact 64 px header strip (PageHeader, one-line subtitle), panel title `text-sm font-semibold`,
  body `text-sm`, captions `text-xs text-muted-foreground`, mono values `font-mono text-mono`.
  Role utilities `text-title/heading/body/label/caption/mono/display` still work.
- **Colour**: tokens only (`bg-card`, `bg-muted`, `text-muted-foreground`, `border-border`,
  `text-success|warning|destructive|info`, tints `bg-<token>/10`). Card surface = `CARD_SURFACE`
  (`rounded-xl bg-card ring-1 ring-foreground/10`). Radii: chips `rounded-md`, controls and cards
  `rounded-xl`, dialogs `rounded-2xl`. No shadows on in-page surfaces.
- Check both themes, RU, KK and EN, 1024 → 1920 px (the sidebar is always open from 1024 px; no top bar there).

## 3. Kit inventory (`src/ui`)

| Component                                                                                                 | Use                                                            |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `Button` (`variant` default/outline/secondary/ghost/destructive/link, `icon`, `loading`)                  | all buttons; one primary per page                              |
| `IconButton` (`label`, `icon`, `variant` ghost/primary/secondary/danger)                                  | icon-only action with tooltip                                  |
| `Input`, `Textarea`, `SearchInput`, `Select*`, `Checkbox`, `ToggleSwitch`/`Switch`, `Label`, `FieldError` | form controls                                                  |
| `Badge` (default/secondary/outline/success/info/warning/destructive)                                      | statuses; domain badges in `components/badges`                 |
| `Card*`, `SectionPanel` (`title`, `subtitle`, `icon`, `actions`, `footer`, `flush`)                       | THE card of a page                                             |
| `MetricTile` (`icon`, `tone`, `label`, `value`, `hint`, `to`/`onClick`, `loading`, `progress`)            | KPI tile inside `StatGrid`; `MetricCard` is the legacy wrapper |
| `PageHeader`                                                                                              | used by `Page`; don't call directly                            |
| `Tabs*` (with panels), `SegmentedTabs` (`items`, `value`, `onChange`, `stretch`)                          | section / filter switch, 40 px                                 |
| `Dialog*` (`DialogContent size`), `AlertDialog*`, `Sheet*` (`side`, `SheetBody`, `SheetFooter`)           | Radix only; never a hand-made portal modal                     |
| `Alert`, `AlertTitle`, `AlertDescription` (default/info/success/warning/destructive)                      | inline notice                                                  |
| `DropdownMenu*`, `Popover*`, `Tooltip*`                                                                   | menus, filter panels, hints                                    |
| `Table*`, `TablePagination`, `useTableSort`                                                               | primitives under `DataTable`                                   |
| `EmptyState`, `ErrorState`, `LoadingState`, `Skeleton`, `skeletons.tsx`                                   | the three states                                               |
| `Breadcrumb*`, `Stepper` (`steps`, `current`), `Progress`, `Toaster`                                      | navigation, wizards, progress, toasts                          |

## 4. Page components (`src/components`)

- `Page({title, subtitle, actions, tabs, onBack})`, `Section({title, description, actions})`
  (titled block without a card), `QueryView({query, isEmpty, empty, skeleton, skeletonColumns, fill})`.
- `DataTable({columns, rows, rowKey, caption, onRowClick, fill, toolbar, footer, empty, pageSize,
initialSort, fixed})`; `Column {id, header, cell, className, numeric, align, actions, sortValue}`.
- `layout.tsx`: `PanelGrid({columns=2, minWidth=320, fill})`, `StatGrid({columns=4, minWidth=220})`,
  `SplitView({ratio='1:1'|'2:1'|'1:2', collapseBelow=720, fill})`, `FormGrid({columns=2})`,
  `Toolbar({children, actions})`, `ToolbarCount`, `DetailsList({items:[{label,value,mono,full}],
columns=3, layout='grid'|'rows'})`.
- `FormDialog({title, description, submitLabel, busy, error, onSubmit, size})`, `Field`, `ToggleRow`,
  `ConfirmDialog`, `CodeBlock`/`Copy*`, `ChipsInput`, `PendingChangesNotice`, badges.

## 5. i18n without merge conflicts

Every string in RU and EN. Each redesign agent adds keys ONLY to its own pair
`src/i18n/ru-rd-<id>.ts` + `en-rd-<id>.ts` (ids: `entry`, `people`, `infra`, `approvals`, `gateway`;
already merged into the catalogs). Do not edit `ru.ts`, `en.ts`, `index.ts` or another agent's
files; reuse existing keys freely. Prefix new keys with the screen (`members.kpi.active`). The EN
file is typed by the RU one, and `i18n.test.ts` checks parity and placeholders.

## 6. Checks and screenshots

```sh
pnpm --filter @jafari-terminal/team-admin typecheck   # then: lint, test, build (one at a time)
pnpm --filter @jafari-terminal/team-admin exec vite --mode mocked --port 519x   # never 5181
node apps/team-admin/scripts/shots.mjs --base http://127.0.0.1:519x --routes /groups,/members
```

`shots.mjs` writes `apps/team-admin/.shots/<route>__<WxH>__<theme>__<lang>.png` (git-ignored) for
1440×900 and 1024×700 × light/dark × ru/en. Options: `--as olga|aigerim|alice|none`, `--sizes`,
`--themes`, `--langs`, `--click '<playwright selector>'` (open a dialog),
`--name`, `--full`. Look at the PNGs before you call a screen done; keep tests green and update a
test only where markup changed on purpose.
