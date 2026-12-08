import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CertFile,
  CertInfo,
  CertScan,
  CryptoEnvironment,
} from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { certsApi } from './api';
import CertsSection from './CertsSection';

vi.mock('@tauri-apps/api/menu', () => import('../../../test/nativeMenu'));
vi.mock('./api', () => ({
  certsApi: {
    scan: vi.fn(),
    inspect: vi.fn(),
    env: vi.fn(),
    tls: vi.fn(),
    keystore: vi.fn(),
    verify: vi.fn(),
    keyMatch: vi.fn(),
    convert: vi.fn(),
    keystoreImport: vi.fn(),
    keystoreDelete: vi.fn(),
    checkHostname: vi.fn(),
    exportLocal: vi.fn(),
  },
}));

const api = vi.mocked(certsApi);

const leaf: CertInfo = {
  subject: 'CN=web.example.com',
  issuer: 'CN=Example CA',
  commonName: 'web.example.com',
  issuerCommonName: 'Example CA',
  subjectAltNames: ['DNS:web.example.com'],
  serial: '01',
  version: 3,
  notBefore: 0,
  notAfter: 4102444800000,
  daysLeft: 400,
  validity: 'valid',
  sha256: 'AA',
  sha1: 'BB',
  signatureAlgorithm: 'sha256WithRSAEncryption',
  signatureOid: '1.2.840.113549.1.1.11',
  publicKeyAlgorithm: 'RSA',
  publicKeyOid: '1.2.840.113549.1.1.1',
  publicKeyBits: 2048,
  publicKeyCurve: null,
  isCa: false,
  selfIssued: false,
  keyUsage: [],
  extendedKeyUsage: [],
  gost: false,
  pem: '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n',
} as CertInfo;

const scan: CertScan = {
  files: [
    { path: '/etc/ssl/certs/web.pem', size: 2048, modified: 0, kind: 'pem' },
    { path: '/opt/app/store.jks', size: 4096, modified: 0, kind: 'jks' },
  ],
  bundles: [],
  truncated: false,
};

const pemFile: CertFile = {
  path: '/etc/ssl/certs/web.pem',
  kind: 'pem',
  size: 2048,
  certificates: [leaf],
  chain: { order: [0], complete: false, unrelated: [] },
  errors: [],
  privateKeys: 0,
  encryptedKeys: 0,
  truncated: false,
};

const env: CryptoEnvironment = {
  openssl: 'OpenSSL 3.0.13',
  providers: ['default'],
  engines: [],
  gost: false,
  keytool: null,
  java: null,
} as CryptoEnvironment;

function show() {
  render(
    <TooltipProvider>
      <CertsSection sessionId="s1" tabId="t1" />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  api.scan.mockResolvedValue(scan);
  api.env.mockResolvedValue(env);
  api.inspect.mockResolvedValue(pemFile);
});

describe('CertsSection', () => {
  it('lists found files and opens one with its certificate details', async () => {
    show();
    const grid = await screen.findByRole('grid', { name: 'Файлы сертификатов' });
    const row = await within(grid).findByText('/etc/ssl/certs/web.pem');
    expect(within(grid).getByText('/opt/app/store.jks')).toBeInTheDocument();
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row, { button: 0 });
    await waitFor(() => expect(api.inspect).toHaveBeenCalled());
    expect(api.inspect.mock.calls[0]?.[1]).toBe('/etc/ssl/certs/web.pem');
    expect(await screen.findByText('CN=web.example.com')).toBeInTheDocument();
    expect(screen.getByText('sha256WithRSAEncryption')).toBeInTheDocument();
  });

  it('shows no details pane until a file is chosen', async () => {
    show();
    const grid = await screen.findByRole('grid', { name: 'Файлы сертификатов' });
    await within(grid).findByText('/etc/ssl/certs/web.pem');
    expect(screen.queryByRole('region', { name: 'Подробности сертификата' })).toBeNull();
    expect(api.inspect).not.toHaveBeenCalled();
  });

  it('shows the scan error', async () => {
    api.scan.mockRejectedValue({ code: 'remote.failed', message: 'boom' });
    show();
    expect(await screen.findByText('Не удалось просканировать сервер')).toBeInTheDocument();
  });

  it('switches to the environment tab', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Окружение' }));
    expect(await screen.findByText('OpenSSL 3.0.13')).toBeInTheDocument();
    expect(screen.getByText('Не поддерживается')).toBeInTheDocument();
  });

  it('runs a TLS check from the server', async () => {
    api.tls.mockResolvedValue({
      target: 'example.com:443',
      serverName: 'example.com',
      state: 'refused',
      protocol: null,
      cipher: null,
      tempKey: null,
      peerSignature: null,
      certificates: [],
      chain: { order: [], complete: false, unrelated: [] },
      verifyCode: null,
      verifyMessage: null,
      hostname: null,
      message: null,
      checkedAt: 1,
    } as never);
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Проверка TLS' }));
    fireEvent.change(screen.getByLabelText('Хост'), { target: { value: 'example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    expect(await screen.findByText('Соединение отклонено')).toBeInTheDocument();
    expect(api.tls).toHaveBeenCalledWith('s1', 'example.com', 443, null);
  });
});
