// One size scale for every interactive control (StudentHub control-size.ts).
//
// Exactly four sizes — sm/md/lg/xl — and the same height for every control of one
// size: a button, a field, a select in one row (page header, toolbar, form) line up
// without manual classes. Width comes from the content.
//
// Heights: sm 32 · md 36 · lg 40 · xl 44 px.
// `lg` is the default everywhere — the normal size of the console: toolbars, page
// actions, forms, dialogs. `sm` is for controls inside a table row
// (`ControlSizeProvider size="sm"`, DataTable does it), `md` for dense strips inside a
// card header, `xl` for the sign-in form and primary buttons of empty pages.
export type ControlSize = 'sm' | 'md' | 'lg' | 'xl';

export const CONTROL_SIZES: ControlSize[] = ['sm', 'md', 'lg', 'xl'];

// Controls with inline content (button, menu trigger): height + paddings + icon size.
export const CONTROL_SIZE: Record<ControlSize, string> = {
  sm: "h-8 gap-1.5 rounded-lg px-3 text-[0.8125rem] [&_svg:not([class*='size-'])]:size-4",
  md: "h-9 gap-2 px-3.5 text-sm [&_svg:not([class*='size-'])]:size-4",
  lg: "h-10 gap-2 px-4 text-sm [&_svg:not([class*='size-'])]:size-4",
  xl: "h-11 gap-2 px-5 text-base [&_svg:not([class*='size-'])]:size-4",
};

// Icon-only controls: a square of the scale's height, no horizontal padding.
export const CONTROL_SQUARE: Record<ControlSize, string> = {
  sm: "size-8 gap-0 rounded-lg px-0 [&_svg:not([class*='size-'])]:size-4",
  md: "size-9 gap-0 px-0 [&_svg:not([class*='size-'])]:size-4",
  lg: "size-10 gap-0 px-0 [&_svg:not([class*='size-'])]:size-4",
  xl: "size-11 gap-0 px-0 [&_svg:not([class*='size-'])]:size-5",
};

// Text fields and selects: the same heights, their own paddings.
export const FIELD_SIZE: Record<ControlSize, string> = {
  sm: 'h-8 rounded-lg px-3 text-sm',
  md: 'h-9 px-3 text-sm',
  lg: 'h-10 px-3.5 text-sm',
  xl: 'h-11 px-3.5 text-sm',
};

// Multi-line field: the content sets the height, the scale sets the minimum.
export const AREA_SIZE: Record<ControlSize, string> = {
  sm: 'min-h-16 px-3 py-2 text-sm',
  md: 'min-h-20 px-3 py-2 text-sm',
  lg: 'min-h-24 px-3.5 py-2.5 text-sm',
  xl: 'min-h-32 px-3.5 py-3 text-sm',
};
