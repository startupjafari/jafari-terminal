import { mockIPC } from '@tauri-apps/api/mocks';
import { describe, expect, it } from 'vitest';

import { ask, confirm, message, openDirectory, openFile, safeFileName, saveFile } from './dialog';
import { IpcError } from './errors';

/**
 * Pins the wire format of tauri-plugin-dialog 2.9.0 (`src/commands.rs`,
 * `src/models.rs`, `api-iife.js` of the crate). If the plugin changes it,
 * these tests are the place to update together with ADR-0018.
 */
function record(answer: unknown) {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return answer;
  });
  return calls;
}

describe('openFile', () => {
  it('calls plugin:dialog|open for one file and returns the path', async () => {
    const calls = record('/home/u/snippets.json');
    const path = await openFile({
      title: 'Импорт',
      defaultPath: '/home/u/snippets.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    expect(path).toBe('/home/u/snippets.json');
    expect(calls).toEqual([
      {
        cmd: 'plugin:dialog|open',
        args: {
          options: {
            title: 'Импорт',
            defaultPath: '/home/u/snippets.json',
            filters: [{ name: 'JSON', extensions: ['json'] }],
            multiple: false,
            directory: false,
          },
        },
      },
    ]);
  });

  it('returns null on cancel and sends no empty fields', async () => {
    const calls = record(null);
    expect(await openFile({ defaultPath: '' })).toBeNull();
    expect(calls[0]?.args).toEqual({ options: { multiple: false, directory: false } });
  });
});

describe('openDirectory', () => {
  it('asks for one folder', async () => {
    const calls = record('/srv/out');
    expect(await openDirectory({ title: 'Папка', defaultPath: '/home/u' })).toBe('/srv/out');
    expect(calls).toEqual([
      {
        cmd: 'plugin:dialog|open',
        args: {
          options: {
            title: 'Папка',
            defaultPath: '/home/u',
            multiple: false,
            directory: true,
            canCreateDirectories: true,
          },
        },
      },
    ]);
  });

  it('returns null on cancel', async () => {
    record(null);
    expect(await openDirectory()).toBeNull();
  });
});

describe('saveFile', () => {
  it('calls plugin:dialog|save with the suggested path and filters', async () => {
    const calls = record('/home/u/out.json');
    const path = await saveFile({
      title: 'Экспорт',
      defaultPath: '/home/u/jafari-terminal-snippets.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    expect(path).toBe('/home/u/out.json');
    expect(calls).toEqual([
      {
        cmd: 'plugin:dialog|save',
        args: {
          options: {
            title: 'Экспорт',
            defaultPath: '/home/u/jafari-terminal-snippets.json',
            filters: [{ name: 'JSON', extensions: ['json'] }],
            canCreateDirectories: true,
          },
        },
      },
    ]);
  });

  it('returns null on cancel', async () => {
    record(null);
    expect(await saveFile()).toBeNull();
  });

  it('suggests names Windows accepts, paths stay as they are', async () => {
    expect(safeFileName('*.example.com.pem')).toBe('_.example.com.pem');
    expect(safeFileName('a:b?c|d"e<f>g.log')).toBe('a_b_c_d_e_f_g.log');
    expect(safeFileName('con.txt')).toBe('_con.txt');
    expect(safeFileName('trailing. ')).toBe('trailing');
    expect(safeFileName('...')).toBe('file');
    expect(safeFileName('/home/u/x:y.json')).toBe('/home/u/x:y.json');
    expect(safeFileName('C:\\Users\\u\\out.json')).toBe('C:\\Users\\u\\out.json');
    const calls = record(null);
    await saveFile({ defaultPath: 'cert:1.pem' });
    expect(calls[0]!.args).toEqual({
      options: { defaultPath: 'cert_1.pem', canCreateDirectories: true },
    });
  });
});

describe('message dialogs', () => {
  it('ask uses Yes/No buttons and is true only for Yes', async () => {
    let calls = record('Yes');
    expect(await ask('Удалить?', { title: 'Jafari Terminal', kind: 'warning' })).toBe(true);
    expect(calls).toEqual([
      {
        cmd: 'plugin:dialog|message',
        args: { message: 'Удалить?', title: 'Jafari Terminal', kind: 'warning', buttons: 'YesNo' },
      },
    ]);
    calls = record('No');
    expect(await ask('Удалить?')).toBe(false);
    expect(calls[0]?.args).toEqual({ message: 'Удалить?', buttons: 'YesNo' });
  });

  it('ask with custom labels compares the pressed label', async () => {
    const calls = record('Удалить');
    expect(await ask('Точно?', { okLabel: 'Удалить', cancelLabel: 'Оставить' })).toBe(true);
    expect(calls[0]?.args).toEqual({
      message: 'Точно?',
      buttons: { OkCancelCustom: ['Удалить', 'Оставить'] },
    });
    record('Оставить');
    expect(await ask('Точно?', { okLabel: 'Удалить', cancelLabel: 'Оставить' })).toBe(false);
  });

  it('confirm uses Ok/Cancel; closing the window counts as cancel', async () => {
    let calls = record('Ok');
    expect(await confirm('Продолжить?')).toBe(true);
    expect(calls[0]).toEqual({
      cmd: 'plugin:dialog|message',
      args: { message: 'Продолжить?', buttons: 'OkCancel' },
    });
    record('Cancel');
    expect(await confirm('Продолжить?')).toBe(false);
    // Only an OK label given: the cancel button keeps the plugin's default text.
    calls = record('Cancel');
    expect(await confirm('Продолжить?', { okLabel: 'Да' })).toBe(false);
    expect(calls[0]?.args).toEqual({
      message: 'Продолжить?',
      buttons: { OkCancelCustom: ['Да', 'Cancel'] },
    });
  });

  it('message shows one button, custom text when given', async () => {
    let calls = record('Ok');
    await message('Готово', { title: 'Jafari Terminal', kind: 'info' });
    expect(calls[0]).toEqual({
      cmd: 'plugin:dialog|message',
      args: { message: 'Готово', title: 'Jafari Terminal', kind: 'info', buttons: 'Ok' },
    });
    calls = record('Понятно');
    await message('Готово', { okLabel: 'Понятно' });
    expect(calls[0]?.args).toEqual({ message: 'Готово', buttons: { OkCustom: 'Понятно' } });
  });
});

describe('errors', () => {
  it('a denied permission becomes an IpcError', async () => {
    mockIPC(() => {
      throw 'dialog.open not allowed. Permissions associated with this command: dialog:allow-open';
    });
    const err = await openFile().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IpcError);
    expect((err as IpcError).code).toBe('ipc.failure');
    expect((err as IpcError).message).toContain('not allowed');
  });
});
