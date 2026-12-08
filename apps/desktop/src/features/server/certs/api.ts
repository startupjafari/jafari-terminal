import type {
  CertFile,
  CertScan,
  ConvertRequest,
  CryptoEnvironment,
  HostnameCheck,
  KeyMatch,
  Keystore,
  KeystoreType,
  SudoChoice,
  TlsReport,
  VerifyReport,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Certificate Manager IPC (ТЗ §14): typed requests only — the core builds
 * every command from its registry. Passwords go to the core, which sends
 * them to the server on stdin (never on a command line or into the audit).
 */
export const certsApi = {
  scan: (sessionId: string, sudo: SudoChoice) => call<CertScan>('cert_scan', { sessionId, sudo }),
  inspect: (sessionId: string, path: string, sudo: SudoChoice) =>
    call<CertFile>('cert_inspect', { sessionId, path, sudo }),
  keystore: (
    sessionId: string,
    path: string,
    kind: KeystoreType,
    password: string | null,
    sudo: SudoChoice,
  ) => call<Keystore>('cert_keystore', { sessionId, path, kind, password, sudo }),
  verify: (sessionId: string, path: string, caFile: string | null, sudo: SudoChoice) =>
    call<VerifyReport>('cert_verify', { sessionId, path, caFile, sudo }),
  tls: (sessionId: string, host: string, port: number, serverName: string | null) =>
    call<TlsReport>('cert_tls', { sessionId, host, port, serverName }),
  keyMatch: (
    sessionId: string,
    certPath: string,
    keyPath: string,
    password: string | null,
    sudo: SudoChoice,
  ) => call<KeyMatch>('cert_key_match', { sessionId, certPath, keyPath, password, sudo }),
  env: (sessionId: string) => call<CryptoEnvironment>('cert_env', { sessionId }),
  convert: (
    sessionId: string,
    request: ConvertRequest,
    password: string | null,
    keyPassword: string | null,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<void>('cert_convert', {
      sessionId,
      request,
      password,
      keyPassword,
      sudo,
      confirmed,
    }),
  keystoreImport: (
    sessionId: string,
    keystore: string,
    alias: string,
    certPath: string,
    password: string | null,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<void>('cert_keystore_import', {
      sessionId,
      keystore,
      alias,
      certPath,
      password,
      sudo,
      confirmed,
    }),
  keystoreDelete: (
    sessionId: string,
    keystore: string,
    alias: string,
    password: string | null,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<void>('cert_keystore_delete', { sessionId, keystore, alias, password, sudo, confirmed }),
  checkHostname: (pem: string, host: string) =>
    call<HostnameCheck>('cert_check_hostname', { pem, host }),
  exportLocal: (pem: string, der: boolean, path: string) =>
    call<void>('cert_export_local', { pem, der, path }),
};
