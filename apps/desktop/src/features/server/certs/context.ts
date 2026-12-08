import type { CryptoEnvironment, SudoChoice } from '@jafari-terminal/shared-types';

/** What every part of the section needs. */
export interface CertsCtx {
  sessionId: string;
  sudo: SudoChoice;
  /** The server's crypto environment (null while loading or unknown). */
  env: CryptoEnvironment | null;
}
