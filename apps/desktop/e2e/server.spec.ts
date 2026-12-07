import { emitCoreEvent, expect, ipcCalls, openApp, test } from './support/app';

const main = (page: import('@playwright/test').Page) => page.getByRole('main');

/**
 * Server Workspace (ТЗ §3, stage 1): a connected SSH tab gets its section
 * bar; Обзор shows what Capability Detection found; the classic mode is the
 * bare terminal; the sidebar collapses to a rail. The fake core answers
 * `server_capabilities` with an Ubuntu server (src/test/fakeCore.ts).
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
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/overview.png` : undefined,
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
