import { invoke } from '@tauri-apps/api/core';

import { toIpcError } from './errors';

/**
 * Native system dialogs through `tauri-plugin-dialog` 2.9 (ADR-0018).
 *
 * The npm package `@tauri-apps/plugin-dialog` is not installed, so the
 * plugin's three Rust commands are called directly. Names and argument
 * shapes are taken from the crate (`src/commands.rs`, `src/models.rs`,
 * `api-iife.js`); `dialog.test.ts` pins them:
 *
 * - `plugin:dialog|open`    `{ options: OpenDialogOptions }`  → path | null
 * - `plugin:dialog|save`    `{ options: SaveDialogOptions }`  → path | null
 * - `plugin:dialog|message` `{ message, title?, kind?, buttons? }` → button result
 *
 * The dialog only returns a path chosen by the user. Reading or writing the
 * file stays with the core's own commands (ADR-0001); no `fs` permission is
 * granted to the WebView.
 */

/** A file-type filter; extensions are given without the dot. */
export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface OpenFileOptions {
  /** Window title of the dialog. */
  title?: string;
  /** Folder to open in, or a file to preselect (its folder opens). */
  defaultPath?: string;
  filters?: DialogFilter[];
}

export interface OpenDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface SaveFileOptions {
  title?: string;
  /** Folder plus a suggested file name, e.g. `/home/u/snippets.json`. */
  defaultPath?: string;
  filters?: DialogFilter[];
}

export type MessageKind = 'info' | 'warning' | 'error';

export interface MessageOptions {
  title?: string;
  kind?: MessageKind;
  /** Text of the single button instead of the OS default «OK». */
  okLabel?: string;
}

export interface AskOptions {
  title?: string;
  kind?: MessageKind;
  /** Custom button texts; both default to the OS wording. */
  okLabel?: string;
  cancelLabel?: string;
}

/** `MessageDialogButtons` as serde serialises it (externally tagged enum). */
type Buttons =
  'Ok' | 'OkCancel' | 'YesNo' | { OkCustom: string } | { OkCancelCustom: [string, string] };

/** `MessageDialogResult`: `Yes`/`No`/`Ok`/`Cancel`, or the label of a custom button. */
type MessageResult = string;

/** Drops `undefined` fields so the payload holds exactly what was set. */
function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

async function plugin<T>(cmd: 'open' | 'save' | 'message', args: Record<string, unknown>) {
  try {
    return await invoke<T>(`plugin:dialog|${cmd}`, args);
  } catch (e) {
    throw toIpcError(e);
  }
}

/** Lets the user pick one existing file. Resolves to its path, or `null` on cancel. */
export async function openFile(opts: OpenFileOptions = {}): Promise<string | null> {
  const picked = await plugin<string | null>('open', {
    options: defined({
      title: opts.title,
      defaultPath: opts.defaultPath || undefined,
      filters: opts.filters,
      multiple: false,
      directory: false,
    }),
  });
  return picked ?? null;
}

/** Lets the user pick one folder. Resolves to its path, or `null` on cancel. */
export async function openDirectory(opts: OpenDirectoryOptions = {}): Promise<string | null> {
  const picked = await plugin<string | null>('open', {
    options: defined({
      title: opts.title,
      defaultPath: opts.defaultPath || undefined,
      multiple: false,
      directory: true,
      // macOS only: a "New Folder" button for export destinations.
      canCreateDirectories: true,
    }),
  });
  return picked ?? null;
}

// ── s7e: Windows-safe suggested names (ADR-0034) ──
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A suggested file name that every OS accepts: a server's file or a
 * certificate's name may hold `:` `*` `?` … which Windows refuses in a name
 * (and its save dialog then fails). A value with a folder in it is the OS's
 * own path and is left alone.
 */
export function safeFileName(name: string): string {
  if (/[/\\]/.test(name)) return name;
  // eslint-disable-next-line no-control-regex
  let n = name.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  if (WINDOWS_RESERVED.test(n)) n = `_${n}`;
  return n || 'file';
}
// ── end s7e ──

/**
 * Asks where to save a file. Resolves to the chosen path, or `null` on cancel.
 * Nothing is written: the caller passes the path to a core command.
 */
export async function saveFile(opts: SaveFileOptions = {}): Promise<string | null> {
  const picked = await plugin<string | null>('save', {
    options: defined({
      title: opts.title,
      defaultPath: opts.defaultPath ? safeFileName(opts.defaultPath) : undefined,
      filters: opts.filters,
      canCreateDirectories: true,
    }),
  });
  return picked ?? null;
}

function twoButtons(opts: AskOptions | undefined, fallback: Buttons, ok: string, cancel: string) {
  const custom = opts?.okLabel || opts?.cancelLabel;
  const okText = opts?.okLabel || ok;
  const buttons: Buttons = custom
    ? { OkCancelCustom: [okText, opts?.cancelLabel || cancel] }
    : fallback;
  return { buttons, okResult: custom ? okText : ok };
}

async function show(
  message: string,
  title: string | undefined,
  kind: MessageKind | undefined,
  buttons: Buttons,
) {
  return plugin<MessageResult>('message', defined({ message, title, kind, buttons }));
}

/** Yes/No question. `true` only when the user answers «Да». */
export async function ask(message: string, opts?: AskOptions): Promise<boolean> {
  const { buttons, okResult } = twoButtons(opts, 'YesNo', 'Yes', 'No');
  return (await show(message, opts?.title, opts?.kind, buttons)) === okResult;
}

/** OK/Cancel confirmation. `true` only when the user presses OK. */
export async function confirm(message: string, opts?: AskOptions): Promise<boolean> {
  const { buttons, okResult } = twoButtons(opts, 'OkCancel', 'Ok', 'Cancel');
  return (await show(message, opts?.title, opts?.kind, buttons)) === okResult;
}

/** Informational box with one button; resolves when it is closed. */
export async function message(text: string, opts?: MessageOptions): Promise<void> {
  const buttons: Buttons = opts?.okLabel ? { OkCustom: opts.okLabel } : 'Ok';
  await show(text, opts?.title, opts?.kind, buttons);
}
