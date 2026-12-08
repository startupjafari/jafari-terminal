import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { CoreEvent, UpdateProgress } from '@jafari-terminal/shared-types';

/** Must match `CORE_EVENT` in src-tauri/src/lib.rs. */
export const CORE_EVENT = 'jafari-terminal://core-event';

export function onCoreEvent(handler: (event: CoreEvent) => void): Promise<UnlistenFn> {
  return listen<CoreEvent>(CORE_EVENT, (e) => handler(e.payload));
}

/** Must match `UPDATE_PROGRESS_EVENT` in src-tauri/src/commands_update.rs. */
export const UPDATE_PROGRESS_EVENT = 'jafari-terminal://update-progress';

export function onUpdateProgress(handler: (p: UpdateProgress) => void): Promise<UnlistenFn> {
  return listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (e) => handler(e.payload));
}
