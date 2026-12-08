import { emitCoreEvent, expect, ipcCalls, openApp, test } from './support/app';

const main = (page: import('@playwright/test').Page) => page.getByRole('main');

/**
 * Server Workspace (ТЗ §3–§6, §28, stages 1–2): a connected SSH tab gets its
 * section bar; Обзор shows what Capability Detection found and the live
 * load; Файлы opens SFTP over the same session and F4 edits a file in the
 * Редактор; hybrid puts the files beside the terminal; the classic mode is
 * the bare terminal; the sidebar collapses to a rail. The fake core answers
 * for an Ubuntu server (src/test/fakeCore.ts).
 */
test('an SSH tab becomes a server workspace', async ({ page }) => {
  await openApp(page);
  await main(page).getByRole('button', { name: 'Импорт из ~/.ssh/config' }).click();
  const quick = main(page).getByRole('textbox', { name: 'Адрес сервера: user@host:port' });
  await quick.fill('web1');
  await quick.press('Enter');
  const open = (await ipcCalls(page)).find((c) => c.cmd === 'session_open_ssh');
  const profileId = (open?.args as { profileId: string }).profileId;

  // The core reports the connection up: the bar appears, detection runs once.
  await emitCoreEvent(page, {
    type: 'sessionChanged',
    session: {
      id: 'sess-1',
      kind: {
        type: 'ssh',
        profileId,
        profileName: 'web1',
        host: 'web1.example.com',
        port: 22,
        username: 'deploy',
        viaJump: false,
      },
      title: 'web1',
      state: 'connected',
      exit: null,
      error: null,
      createdAt: Date.now(),
      revision: 5,
      logging: null,
    },
  });
  const bar = page.getByRole('tablist', { name: 'Разделы сервера' });
  await expect(bar.getByRole('tab', { name: 'Терминал' })).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(async () => (await ipcCalls(page)).filter((c) => c.cmd === 'server_capabilities').length)
    .toBe(1);

  await bar.getByRole('tab', { name: 'Обзор' }).click();
  const overview = page.getByRole('tabpanel', { name: 'Обзор' });
  await expect(overview.getByText('Ubuntu 24.04.1 LTS')).toBeVisible();
  await expect(overview.getByText('демон 27.3.1')).toBeVisible();
  // Live load (stage 2): rates from two polls, disks, services, processes.
  const live = overview.getByRole('region', { name: 'Нагрузка' });
  await expect(live.getByRole('button', { name: /CPU\s*25%/ })).toBeVisible();
  await expect(live.getByRole('meter', { name: '/var/lib/docker' })).toHaveAttribute(
    'aria-valuenow',
    '93',
  );
  await expect(live.getByText('backup.service')).toBeVisible();
  await expect(live.getByText('nginx: worker process')).toBeVisible();
  // The polls are not operations: the list stays the user's.
  await expect(overview.getByText('Пока ничего не выполнялось')).toBeVisible();
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/overview.png` : undefined,
    fullPage: true,
  });

  // Files over the same session; F4 opens a file in the editor; Ctrl+S saves.
  await bar.getByRole('tab', { name: 'Файлы' }).click();
  const remote = page.getByRole('region', { name: 'Сервер «web1»' });
  const row = remote.getByRole('row', { name: /nginx\.conf/ });
  await row.click();
  await row.press('F4');
  await expect(bar.getByRole('tab', { name: 'Редактор' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'nginx.conf' })).toBeVisible();
  const text = page.getByRole('textbox', { name: 'Содержимое nginx.conf' });
  await expect(text).toContainText('listen 80;');
  await text.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' # edited');
  await expect(page.getByLabel('Есть несохранённые изменения')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText(/Сохранено: nginx\.conf\. Прежняя версия:/)).toBeVisible();
  await expect(page.getByLabel('Есть несохранённые изменения')).toBeHidden();
  const saved = (await ipcCalls(page)).find((c) => c.cmd === 'files_write_text');
  expect((saved?.args as { expectedVersion: string }).expectedVersion).toBe('v1');
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/editor.png` : undefined,
  });

  // Hybrid: the terminal with the files beside it.
  await page.getByRole('button', { name: 'Режим' }).click();
  await page.getByRole('menuitem', { name: /Гибридный режим/ }).click();
  await bar.getByRole('tab', { name: 'Файлы' }).click();
  await expect(
    page.getByRole('tabpanel', { name: 'Раздел рядом с терминалом: Файлы' }),
  ).toBeVisible();
  await expect(bar.getByRole('tab', { name: 'Терминал' })).toBeHidden();
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/hybrid.png` : undefined,
  });

  // Classic mode: just the terminal; back through the tab's menu.
  await page.getByRole('button', { name: 'Режим' }).click();
  await page.getByRole('menuitem', { name: /Классический терминал/ }).click();
  await expect(bar).toBeHidden();
  await page.getByRole('tab', { name: 'web1' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Визуальный режим' }).click();
  await expect(bar).toBeVisible();

  // The sidebar collapses to a rail and comes back.
  await page.getByRole('button', { name: 'Свернуть боковую панель' }).click();
  await expect(page.getByRole('tree', { name: 'Серверы и туннели' })).toBeHidden();
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/collapsed.png` : undefined,
  });
  await page.getByRole('button', { name: 'Показать боковую панель' }).click();
  await expect(page.getByRole('tree', { name: 'Серверы и туннели' })).toBeVisible();
});
