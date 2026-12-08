import type { CryptoEnvironment, SudoChoice } from '@jafari-terminal/shared-types';

/** What every part of the section needs. */
export interface CertsCtx {
  sessionId: string;
  sudo: SudoChoice;
  /** The server's crypto environment (null while loading or unknown). */
  env: CryptoEnvironment | null;
  // ── s7a: links ──
  /** The server tab (links to other sections). */
  tabId?: string;
  // ── end s7a ──
}
