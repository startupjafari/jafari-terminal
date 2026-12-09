# Loading, empty and error states

UI unification v4 (ADR-0037). Companion to `COMPONENTS.md` (tokens, `Panel`, `DataTable`).
One rule per state; the components named here are the only ones to use.

## The four states of a work area

| State                      | What the user sees                                                 | Component                                                       |
| -------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| First load (nothing shown) | a skeleton of the **same structure** in the same `Panel`           | `shared/ui/skeletons.tsx` (below); a table: `DataTable loading` |
| Refresh of shown data      | the data stays, a thin bar / inline spinner, never a blank         | `DataTable loading` with rows; `LoadingState` inline; `busy`    |
| No data at all             | compact empty block, centred in the panel body, one action at most | `EmptyState` (`kind="empty"`, default)                          |
| Filter hides everything    | «Ничего не найдено» + «Сбросить фильтр»                            | `EmptyState kind="filtered" onResetFilter`                      |
| Load failed                | message, collapsed details, «Повторить»                            | `ErrorState` (`block` with no data, `inline` over kept data)    |

The page header, toolbar, tabs and the `Panel` card are drawn in every state — only the
panel **body** changes. Nothing moves when the data arrives: the skeleton has the real
header height, row height, columns, paddings and card frames (all tokens, so density and
`uiScale` apply by themselves). Missing values are «—», never `0`.

## First load: pick the skeleton by the shape of what loads

| Loads                                    | Skeleton                                                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a `DataTable`                            | nothing to add: pass `loading` (and `rows={[]}`) — DataTable draws a `TableSkeleton` from its **own visible columns** (basis, grow, cap, alignment, cell paddings) under its real header, as many rows as the body holds |
| any other table / grid of rows           | `TableSkeleton columns={[{ width, grow, maxWidth, align }]}` matching it                                                                                                                                                 |
| details / facts (`<dl>`, `PanelSection`) | `DetailsSkeleton rows sections title padded`                                                                                                                                                                             |
| KPI row (`MetricCard`s)                  | `MetricGridSkeleton count cols` (`cols="auto"` = the 10rem auto grid)                                                                                                                                                    |
| a chart (`ChartCard` body)               | `ChartSkeleton` (`card` when even the title is unknown)                                                                                                                                                                  |
| a form / settings rows                   | `FormSkeleton fields layout="stacked"\|"rows" columns={1\|2}`                                                                                                                                                            |
| log, code, command output, editor        | `TextSkeleton lines`                                                                                                                                                                                                     |
| own row list (`ListRow`) / sidebar tree  | `ListSkeleton rows variant="list"\|"tree" icon trailing`                                                                                                                                                                 |
| a stack of group cards (settings pane)   | `CardListSkeleton cards rows` (`components/ListSkeleton` is a thin wrapper)                                                                                                                                              |
| a single line of text of a role          | `SkeletonText role` (`shared/ui/skeleton.tsx`)                                                                                                                                                                           |

- `padded` (default `true`) adds `--panel-pad`; inside `Panel padded` pass `padded={false}`.
- Every structural skeleton is one `role="status"` + `aria-busy` with «Загрузка…» (or
  `label`); its bars are `aria-hidden`. Don't wrap one in another live region.
- Pulsing stops under `prefers-reduced-motion`.
- Prefer rendering the real component in its loading mode over a separate branch:
  `<DataTable rows={data ?? []} loading={!data} … />` instead of
  `!data ? <LoadingState …/> : <DataTable …/>` — the toolbar, header and Panel stay put and
  the empty state can only appear after the first load (`loaded && rows.length === 0`).

## Spinners (`LoadingState`)

- `inline` (default): 16 px `Loader2` + label in one line — a toolbar, a cell, the line
  over a list, a refresh, **an action the user started** (compare, search, send, «check»).
- `block`: the same centred in the panel body — only where the shape of the result is
  truly unknown (a running diagnostic, a job's result, a terminal being started).
- `rows`: legacy alias of a header-less `TableSkeleton` (`columns` may be given); new code
  uses `TableSkeleton` / `DataTable loading`.
- Buttons have their own `busy` / `loading`; a refresh icon may spin (`animate-spin`).
- The spinner glyph is the kit's `Loader2`; don't draw CSS border spinners.

## Empty

- `EmptyState` is compact: 32 px icon circle, heading, one sentence, one action
  (usually the panel's primary). `fill` (default) takes the free height of the panel body
  and centres; `fill={false}` inside a list, a card, a dialog or a popover.
- **No data** ≠ **nothing found**. A search / filter that hides every row shows
  `kind="filtered"` (default icon `SearchX`, «Ничего не найдено», «Под условия поиска и
  фильтров не подходит ни одна запись.») with `onResetFilter` clearing the search and
  filters. Never «Нет данных» for a filter.
- `DataTable` does it itself when its `filterText` hides all rows: pass
  `onClearFilter={() => setFilter('')}` to get the reset button. The consumer's `empty`
  is then only for «no data» (or for its own pre-filters, e.g. «only unused»).
- A one-line caption («Зависимостей нет») is fine for a small sub-list **inside** a card;
  a whole empty panel body is an `EmptyState`.

## Errors

- `ErrorState` `block` (default): centred exactly like `EmptyState` (same paddings,
  icon circle, heading) so swapping one for the other does not jump; `inline`: a strip
  over data that stays visible (a failed refresh). Technical text goes to `details`
  (native `<details>`, collapsed), the action is `onRetry` («Повторить», `retrying`).
  `role="alert"`. Wrappers `ErrorPanel` (sysadmin) and `ErrorLine` (system) are fine.
- `DataTable error` with no rows takes the body (even while a retry is loading); with
  rows, the rows stay and the error is a strip.
- Render crashes: `SectionBoundary` keeps a section's crash on a `Panel` in the
  section's place (the terminal and SSH session keep running) with «Открыть раздел
  заново»; the app-wide `ErrorBoundary` shows the same `ErrorState` with «Попробовать
  снова» and «Перезагрузить интерфейс». Both log to the core.
- A failed load is never shown as an empty list or zeros.

## Checklist for a screen

1. First load: same Panel / toolbar, skeleton of the same structure in the body.
2. Refresh: data stays; spinner inline or the table's top bar.
3. Empty: `EmptyState` with one action; filtered → `kind="filtered"` + reset.
4. Error: `ErrorState` block without data, inline with data; Retry wired.
5. No `Загрузка…` text paragraphs, no hand-made spinners, no `return null` while loading
   (a card that appears later pushes the page down).
