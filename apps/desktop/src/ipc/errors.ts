import type { ErrorPayload } from '@jafari-terminal/shared-types';

import { describeTeamError } from '../features/team/errors';

/** Error returned by a Jafari Terminal command; `code` is the stable contract (ADR-0007). */
export class IpcError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(payload: ErrorPayload) {
    super(payload.message);
    this.name = 'IpcError';
    this.code = payload.code;
    this.details = payload.details;
  }
}

function isPayload(value: unknown): value is ErrorPayload {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ErrorPayload).code === 'string' &&
    typeof (value as ErrorPayload).message === 'string'
  );
}

/** Normalises anything thrown by `invoke` into an IpcError. */
export function toIpcError(raw: unknown): IpcError {
  if (raw instanceof IpcError) return raw;
  if (isPayload(raw)) return new IpcError(raw);
  // Tauri itself rejects with a plain string (missing permission, or a serde
  // message that quotes the offending argument — possibly a secret typed by
  // the user). Drop quoted values and keep it short: such text can end up
  // in the application log through unhandled-rejection reporting.
  const message = raw instanceof Error ? raw.message : String(raw);
  return new IpcError({ code: 'ipc.failure', message: scrubTauriMessage(message) });
}

export function scrubTauriMessage(message: string): string {
  const scrubbed = message.replace(/"(?:[^"\\]|\\.)*"/g, '"…"').replace(/`[^`]*`/g, '`…`');
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}…` : scrubbed;
}

/** Human text for an error, in the UI language. */
export function describeError(e: unknown): string {
  const err = toIpcError(e);
  switch (err.code) {
    case 'conflict':
      return err.message;
    case 'not_found':
      return 'Объект не найден — возможно, он уже удалён.';
    case 'validation.invalid':
      return `Некорректные данные: ${err.message}`;
    case 'storage.failure':
      return 'Ошибка базы данных. Подробности — в журнале приложения.';
    case 'ssh.dns':
      return 'Имя хоста не найдено (DNS).';
    case 'ssh.refused':
      return 'Сервер отклонил соединение — порт закрыт или SSH не запущен.';
    case 'ssh.unreachable':
      return 'Сервер недоступен по сети.';
    case 'ssh.timeout':
      return 'Истекло время ожидания ответа сервера.';
    case 'ssh.hostkey_unknown':
      return 'Ключ сервера неизвестен — нужно подтвердить отпечаток.';
    case 'ssh.hostkey_changed':
      return 'Ключ сервера ИЗМЕНИЛСЯ. Подключение заблокировано: возможна атака «человек посередине».';
    case 'ssh.auth_failed':
      return 'Аутентификация не удалась: неверные учётные данные.';
    case 'ssh.password_required':
      return 'Нужен пароль.';
    case 'ssh.passphrase_required':
      return 'Ключ зашифрован — нужна парольная фраза.';
    case 'ssh.wrong_passphrase':
      return 'Неверная парольная фраза ключа.';
    case 'ssh.agent_unavailable':
      return `ssh-agent недоступен: ${err.message}`;
    case 'ssh.disconnected':
      return 'Соединение потеряно.';
    case 'ssh.key_unreadable':
      return `Не удалось прочитать закрытый ключ: ${err.message.replace(/^cannot read private key /, '')}`;
    case 'ssh.channel_failed':
      return `Сервер отказал в открытии SSH-канала: ${err.message.replace(/^SSH channel refused: /, '')}`;
    case 'ssh.protocol':
      return 'Ошибка протокола SSH. Подробности — в журнале приложения.';
    case 'ssh_config.unreadable':
      return 'Не удалось прочитать ~/.ssh/config.';
    case 'pty.shell_not_found':
      return 'Оболочка не найдена в системе.';
    case 'pty.spawn_failed':
      return 'Не удалось запустить оболочку. Подробности — в журнале приложения.';
    case 'sftp.not_found':
      return 'Файл или каталог не найден.';
    case 'sftp.permission_denied':
      return `Нет прав: ${err.message.replace(/^permission denied: /, '')}`;
    case 'sftp.exists':
      return 'Объект с таким именем уже существует.';
    case 'sftp.invalid_path':
      return 'Недопустимое имя или путь.';
    case 'sftp.disconnected':
      return 'SFTP-соединение потеряно.';
    case 'sftp.not_connected':
      return 'SSH-сессия не подключена.';
    case 'sftp.not_empty':
      return 'Каталог не пуст.';
    case 'sftp.failure':
      return `Ошибка SFTP: ${err.message}`;
    case 'tunnel.port_in_use':
      return `Порт занят: ${err.message.replace(/^port /, '').replace(/ is already in use$/, '')}`;
    case 'tunnel.bind_failed':
      return `Не удалось открыть порт: ${err.message}`;
    case 'tunnel.socks':
      return `Ошибка SOCKS-прокси: ${err.message.replace(/^SOCKS: /, '')}`;
    case 'tunnel.reconnect_failed':
      return 'Туннель не смог переподключиться к серверу.';
    case 'secrets.vault_locked':
      return 'Хранилище паролей заблокировано — введите мастер-пароль.';
    case 'secrets.wrong_master_password':
      return 'Неверный мастер-пароль.';
    case 'remote.timeout':
      return `Сервер не завершил команду вовремя: ${err.message.replace(/^the server did not finish in /, '')}.`;
    case 'remote.cancelled':
      return 'Операция остановлена.';
    case 'remote.not_ssh':
      return 'Инструменты сервера работают только в SSH-сессии.';
    case 'remote.sudo_denied':
      return 'sudo отказал: неверный пароль или нет прав sudo.';
    case 'remote.confirmation_required':
      return 'Действие требует подтверждения.';
    case 'exec.not_connected':
      return 'SSH-сессия не подключена.';
    case 'secrets.no_storage':
      return 'Негде сохранить пароль: системного хранилища нет, создайте зашифрованное хранилище в настройках.';
    default:
      // Team mode (`team.*`, the team host check): docs/teams/CLIENT_IPC.md.
      return describeTeamError(err) ?? err.message;
  }
}
