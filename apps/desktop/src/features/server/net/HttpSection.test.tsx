import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockIPC } from '@tauri-apps/api/mocks';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  HttpResponse,
  HttpSendRequest,
  NetPorts,
  SaveRequestInput,
} from '@jafari-terminal/shared-types';

import { useCapabilities } from '../capabilities';
import { fakeCapabilities } from '../../../test/fakeCore';
import HttpSection from './HttpSection';
import { NetPortsView } from './NetPortsView';
import { emptySpec } from './model';
import { useNetUi } from './store';

const RESPONSE: HttpResponse = {
  failure: null,
  status: 201,
  reason: 'Created',
  httpVersion: 'HTTP/1.1',
  headers: [{ name: 'content-type', value: 'application/json' }],
  body: '{"id":7}',
  bodyBinary: false,
  bodyTruncated: false,
  bodyBytes: 8,
  contentType: 'application/json',
  timings: { dnsMs: 1, connectMs: 2, tlsMs: null, waitMs: 5, downloadMs: 0.2, totalMs: 9 },
  remoteAddress: '127.0.0.1:8080',
  tls: null,
  redirects: [],
  effectiveUrl: 'http://127.0.0.1:8080/items',
  log: ['DNS 127.0.0.1'],
  engine: 'hyper',
};

function fake() {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: a });
    switch (cmd) {
      case 'http_saved':
      case 'http_history':
        return [];
      case 'http_send':
        return RESPONSE;
      case 'http_import_curl':
        return {
          spec: { ...emptySpec(), method: 'PUT', url: 'https://api.example.com/x' },
          warnings: [],
        };
      case 'http_save':
        return {
          id: '00000000-0000-4000-8000-000000000001',
          name: (a.input as SaveRequestInput).name,
          collection: '',
          spec: (a.input as SaveRequestInput).spec,
          hasSecrets: true,
          updatedAt: 1,
        };
      case 'net_ports': {
        const p: NetPorts = {
          at: 1,
          tool: 'ss',
          truncated: false,
          processesHidden: true,
          sudo: false,
          sockets: [
            {
              protocol: 'tcp',
              ipv6: false,
              state: 'LISTEN',
              localAddress: '0.0.0.0',
              localPort: 22,
              remoteAddress: '0.0.0.0',
              remotePort: null,
              recvQ: 0,
              sendQ: 128,
              processes: [{ pid: 812, name: 'sshd' }],
            },
            {
              protocol: 'tcp',
              ipv6: false,
              state: 'LISTEN',
              localAddress: '127.0.0.1',
              localPort: 5432,
              remoteAddress: '0.0.0.0',
              remotePort: null,
              recvQ: 0,
              sendQ: 244,
              processes: [],
            },
          ],
        };
        return p;
      }
      default:
        return null;
    }
  });
  return calls;
}

beforeEach(() => {
  useNetUi.setState({ tab: {}, diag: {}, shown: {}, http: {} });
  useCapabilities.setState({ bySession: {} });
});

describe('HTTP client', () => {
  it('sends the request from this computer and shows the answer', async () => {
    const calls = fake();
    const user = userEvent.setup();
    render(<HttpSection sessionId="s1" tabId="t1" />);
    await user.click(screen.getByLabelText('Адрес запроса'));
    await user.paste('http://127.0.0.1:8080/items');
    await user.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText('201 Created')).toBeInTheDocument();
    expect(screen.getByText(/"id": 7/)).toBeInTheDocument();
    const send = calls.find((c) => c.cmd === 'http_send')!.args.request as HttpSendRequest;
    expect(send.source).toBe('local');
    expect(send.sessionId).toBeNull();
    expect(send.spec.url).toBe('http://127.0.0.1:8080/items');
    expect(send.recordHistory).toBe(true);
  });

  it('greys «send from the server» without curl there', async () => {
    fake();
    useCapabilities.setState({
      bySession: { s1: { status: 'ready', caps: fakeCapabilities({ tools: ['bash'] }) } },
    });
    useNetUi.getState().patchHttp('t1', {
      source: 'server',
      spec: { ...emptySpec(), url: 'http://x/' },
    });
    render(<HttpSection sessionId="s1" tabId="t1" />);
    expect(screen.getByText('На сервере не установлен curl')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeDisabled();
  });

  it('imports a cURL command and saves the request with its secrets in the store', async () => {
    const calls = fake();
    const user = userEvent.setup();
    render(<HttpSection sessionId="s1" tabId="t1" />);
    await user.click(screen.getByRole('button', { name: 'Импорт cURL' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('textbox'));
    await user.paste('curl -X PUT https://api.example.com/x');
    await user.click(within(dialog).getByRole('button', { name: 'Импортировать' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Адрес запроса')).toHaveValue('https://api.example.com/x'),
    );

    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    const save = await screen.findByRole('dialog');
    await user.type(within(save).getByLabelText('Название'), 'Обновить элемент');
    await user.click(within(save).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls.some((c) => c.cmd === 'http_save')).toBe(true));
    const input = calls.find((c) => c.cmd === 'http_save')!.args.input as SaveRequestInput;
    expect(input.keepSecrets).toBe(true);
    expect(input.spec.method).toBe('PUT');
    expect(await screen.findByText('Обновить элемент')).toBeInTheDocument();
  });
});

describe('HTTP request editor', () => {
  it('edits query parameters into the URL and names where the request goes', async () => {
    fake();
    const user = userEvent.setup();
    useNetUi.getState().patchHttp('t1', {
      spec: { ...emptySpec(), url: 'https://api.example.com/items?page=1' },
    });
    render(<HttpSection sessionId="s1" tabId="t1" />);
    expect(screen.getAllByText('Этот компьютер').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /^Query/ }));
    const value = screen.getByDisplayValue('1');
    await user.clear(value);
    await user.type(value, '2');
    expect(screen.getByLabelText('Адрес запроса')).toHaveValue(
      'https://api.example.com/items?page=2',
    );
  });
});

describe('port manager', () => {
  it('lists sockets with processes and filters them', async () => {
    fake();
    const user = userEvent.setup();
    render(<NetPortsView sessionId="s1" />);
    expect(await screen.findByText('sshd')).toBeInTheDocument();
    expect(screen.getByText(/процессы других пользователей скрыты/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Порт, адрес, процесс, PID…'), '5432');
    await waitFor(() => expect(screen.queryByText('sshd')).not.toBeInTheDocument());
    expect(screen.getByText(/Показано 1 из 2 \(ss\)/)).toBeInTheDocument();
  });

  it('marks bindings and says why a process is missing', async () => {
    fake();
    render(<NetPortsView sessionId="s1" />);
    expect(await screen.findByText('sshd')).toBeInTheDocument();
    // 0.0.0.0 is «all interfaces», never «from the Internet».
    expect(screen.getByText('все интерфейсы')).toBeInTheDocument();
    expect(screen.getByText('loopback')).toBeInTheDocument();
    expect(screen.queryByText(/доступен из интернета/i)).toBeNull();
    // The postgres socket has no process: hidden for lack of rights, said so.
    expect(screen.getByText('нет прав')).toBeInTheDocument();
  });
});
