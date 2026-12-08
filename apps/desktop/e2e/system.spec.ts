import { emitCoreEvent, expect, ipcCalls, openApp, test } from './support/app';

const main = (page: import('@playwright/test').Page) => page.getByRole('main');

/**
 * System tools of the Server Workspace (ТЗ §8, §9, §13; Stage 3b,
 * ADR-0024): Службы with the failed unit apart and the details of one,
 * Процессы with the live table and its tree, Диски with the file systems.
 * The fake core answers for an Ubuntu server (src/test/fakeSystem.ts).
 */
test('services, processes and storage of a connected server', async ({ page }) => {
  await openApp(page);
  await main(page).getByRole('button', { name: 'Импорт из ~/.ssh/config' }).click();
  const quick = main(page).getByRole('textbox', { name: 'Адрес сервера: user@host:port' });
  await quick.fill('web1');
  await quick.press('Enter');
  const open = (await ipcCalls(page)).find((c) => c.cmd === 'session_open_ssh');
  const profileId = (open?.args as { profileId: string }).profileId;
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

  // Services: the failed unit is announced apart; the details of nginx.
  await bar.getByRole('tab', { name: 'Службы' }).click();
  const services = page.getByRole('tabpanel', { name: 'Службы' });
  await expect(services.getByText(/Службы с ошибками и проблемами запуска: 1/)).toBeVisible();
  await services.getByRole('gridcell', { name: 'nginx.service' }).click();
  await expect(services.getByRole('button', { name: 'Перезапустить' })).toBeVisible();
  // Secondary actions live in the «Ещё действия» menu (ADR-0035 §8).
  await services.getByRole('button', { name: 'Ещё действия' }).click();
  await expect(page.getByRole('menuitem', { name: 'Изменить конфигурацию' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/services.png` : undefined,
  });

  // Processes: the live table (CPU from two polls), the tree.
  await bar.getByRole('tab', { name: 'Процессы' }).click();
  const processes = page.getByRole('tabpanel', { name: 'Процессы' });
  const grid = processes.getByRole('grid', { name: 'Процессы' });
  await expect(grid.getByText('nginx: worker process')).toBeVisible();
  await expect(grid.getByText('kthreadd')).toBeHidden();
  await processes.getByRole('button', { name: 'Дерево' }).click();
  await expect(grid.getByText('nginx: master process /usr/sbin/nginx')).toBeVisible();
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/processes.png` : undefined,
  });

  // Storage: file systems with usage bars, disks with partitions.
  // Sections that do not fit the bar are in its «Ещё» menu.
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByRole('menuitem', { name: /Диски/ }).click();
  const storage = page.getByRole('tabpanel', { name: 'Диски' });
  await expect(storage.getByRole('meter', { name: '/: 61%' })).toBeVisible();
  await expect(storage.getByText('QEMU HARDDISK')).toBeVisible();
  await page.screenshot({
    path: process.env.E2E_SHOT_DIR ? `${process.env.E2E_SHOT_DIR}/storage.png` : undefined,
    fullPage: true,
  });
});
