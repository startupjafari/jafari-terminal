import { coreSettings, expect, ipcCalls, openApp, test } from './support/app';

/**
 * Release smoke: the main flows of the real UI against the fake core. Each
 * test opens a fresh page (its own storage and fake core).
 */

const main = (page: import('@playwright/test').Page) => page.getByRole('main');

test('boots to Домой: the pinned tab, the empty state, nothing failed', async ({ page }) => {
  await openApp(page);
  const home = page.getByRole('tab', { name: 'Домой' });
  await expect(home).toHaveAttribute('aria-selected', 'true');
  await expect(main(page).getByRole('heading', { name: 'Домой' })).toBeAttached();
  await expect(main(page).getByText('Серверов пока нет')).toBeVisible();
  // The sidebar is always there (ADR-0020), with its sections.
  const sidebar = page.getByRole('complementary', { name: 'Боковая панель' });
  await expect(sidebar.getByText('Все серверы')).toBeVisible();
  await expect(sidebar.getByText('Туннели', { exact: true })).toBeVisible();
  // Settings and profiles were asked for at start-up; no error toast.
  const cmds = (await ipcCalls(page)).map((c) => c.cmd);
  expect(cmds).toEqual(expect.arrayContaining(['settings_get', 'profiles_list', 'groups_list']));
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('navigates: Серверы, Туннели, Терминалы, back Домой; Настройки opens its window', async ({
  page,
}) => {
  await openApp(page);
  const sidebar = page.getByRole('complementary', { name: 'Боковая панель' });
  const home = page.getByRole('tab', { name: 'Домой' });

  await sidebar.getByText('Все серверы').click();
  await expect(main(page).getByText('0 серверов')).toBeVisible();
  await expect(home).toHaveAttribute('aria-selected', 'false');

  // Ctrl+Shift+3: the third section.
  await page.keyboard.press('Control+Shift+3');
  await expect(main(page).getByText('Перенаправление портов через SSH')).toBeVisible();

  await sidebar.getByText('Терминалы').click();
  await expect(main(page).getByText('Нет открытых вкладок')).toBeVisible();

  // Ctrl+H: Домой (ADR-0020).
  await page.keyboard.press('Control+H');
  await expect(home).toHaveAttribute('aria-selected', 'true');
  await expect(main(page).getByText('Серверов пока нет')).toBeVisible();

  // Settings is a window of its own: the core is asked to open it.
  await sidebar.getByRole('button', { name: /Настройки/ }).click();
  await expect
    .poll(async () => (await ipcCalls(page)).filter((c) => c.cmd === 'app_open_window'))
    .toEqual([{ cmd: 'app_open_window', args: { kind: 'settings', pane: null, dark: true } }]);
});

test('adds a server through the dialog and lists it', async ({ page }) => {
  await openApp(page);
  await main(page).getByRole('button', { name: 'Добавить первый сервер' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый сервер' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Название').fill('web1');
  await dialog.getByLabel('Хост').fill('web1.example.com');
  await dialog.getByLabel('Пользователь').fill('deploy');
  await dialog.getByRole('button', { name: 'Создать' }).click();
  await expect(dialog).toBeHidden();

  const created = (await ipcCalls(page)).find((c) => c.cmd === 'profile_create');
  expect(created?.args).toMatchObject({
    input: { name: 'web1', host: 'web1.example.com', port: 22, username: 'deploy' },
  });
  // In the sidebar's server list and in Все серверы.
  const sidebar = page.getByRole('complementary', { name: 'Боковая панель' });
  await expect(sidebar.getByText('web1', { exact: true })).toBeVisible();
  await sidebar.getByText('Все серверы').click();
  await expect(main(page).getByText('1 сервер', { exact: true })).toBeVisible();
  await expect(main(page).getByText('web1', { exact: true }).first()).toBeVisible();
});

test('the command palette opens with Ctrl+Shift+P and runs a command', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: 'Палитра команд' });
  await expect(palette).toBeVisible();
  await page.keyboard.type('Туннели');
  await expect(palette.getByText('Открыть раздел «Туннели»')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(main(page).getByText('Перенаправление портов через SSH')).toBeVisible();
});

test('Settings → Внешний вид: the theme switches at once and is saved', async ({ page }) => {
  await openApp(page, { window: 'settings' });
  await page.getByRole('tab', { name: 'Внешний вид' }).click();
  const themes = page.getByRole('radiogroup', { name: 'Тема' });
  await expect(themes.getByRole('radio', { name: 'Тёмная' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');

  await themes.getByRole('radio', { name: 'Светлая' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(html).not.toHaveClass(/(^|\s)dark(\s|$)/);
  await expect.poll(async () => (await coreSettings(page)).theme).toBe('light');
});

test('a changed setting persists: the window reopens with it, the main window follows', async ({
  page,
}) => {
  await openApp(page, { window: 'settings' });
  await page.getByRole('tab', { name: 'Внешний вид' }).click();
  await page
    .getByRole('radiogroup', { name: 'Плотность интерфейса' })
    .getByRole('radio', { name: 'Обычная' })
    .click();
  await page
    .getByRole('radiogroup', { name: 'Тема' })
    .getByRole('radio', { name: 'Светлая' })
    .click();
  await expect.poll(async () => (await coreSettings(page)).uiDensity).toBe('comfortable');

  // Reopened: the last pane, the saved values.
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Внешний вид' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(
    page.getByRole('radiogroup', { name: 'Плотность интерфейса' }).getByRole('radio', {
      name: 'Обычная',
    }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // The main window starts with them too (same core).
  await page.goto('/');
  await expect(page.getByRole('tab', { name: 'Домой' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('html')).toHaveAttribute('data-density', 'comfortable');
});

test('a local terminal: Ctrl+Shift+T opens it, keys reach the session, Ctrl+W closes it', async ({
  page,
}) => {
  await openApp(page);
  await page.keyboard.press('Control+Shift+T');
  const tab = page.getByRole('tab', { name: /Bash|sh/ });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Домой' })).toHaveAttribute('aria-selected', 'false');
  const term = main(page).locator('.xterm');
  await expect(term).toBeVisible();

  await term.click();
  await page.keyboard.type('echo hi');
  await page.keyboard.press('Enter');
  await expect
    .poll(async () =>
      (await ipcCalls(page))
        .filter((c) => c.cmd === 'session_write')
        .map((c) => (c.args as { data: string }).data)
        .join(''),
    )
    .toBe('echo hi\r');

  // Ctrl+1 is Домой, Ctrl+2 the first session tab (ADR-0020).
  await page.keyboard.press('Control+1');
  await expect(page.getByRole('tab', { name: 'Домой' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+2');
  await expect(tab).toHaveAttribute('aria-selected', 'true');

  // Ctrl+W closes the tab and its session; the last one gone, Домой is back.
  await page.keyboard.press('Control+W');
  await expect(tab).toHaveCount(0);
  await expect
    .poll(async () => (await ipcCalls(page)).map((c) => c.cmd))
    .toContain('session_close');
  await expect(page.getByRole('tab', { name: 'Домой' })).toHaveAttribute('aria-selected', 'true');
});

test('Windows: a tab menu is drawn in the page; Esc closes it, an item runs', async ({ page }) => {
  // The suite's browser says Windows (Desktop Chrome), where menus are page menus (ADR-0020 §6).
  await openApp(page);
  await page.keyboard.press('Control+Shift+T');
  const tab = page.getByRole('tab', { name: /Bash|sh/ });
  await expect(tab).toHaveAttribute('aria-selected', 'true');

  await tab.click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Переименовать' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  await tab.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Закрыть', exact: true }).click();
  await expect(tab).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Домой' })).toHaveAttribute('aria-selected', 'true');
});

test('Домой: importing ~/.ssh/config adds its hosts once', async ({ page }) => {
  await openApp(page);
  await main(page).getByRole('button', { name: 'Импорт из ~/.ssh/config' }).click();
  await expect(page.getByText('Добавлено 2 сервера')).toBeVisible();
  const sidebar = page.getByRole('complementary', { name: 'Боковая панель' });
  await expect(sidebar.getByRole('treeitem', { name: 'web1' })).toBeVisible();
  await expect(sidebar.getByRole('treeitem', { name: 'db1' })).toBeVisible();

  // Again: nothing doubles (ADR-0020 §3).
  await main(page).getByRole('button', { name: 'Импорт из ~/.ssh/config' }).click();
  await expect(page.getByText('Новых серверов нет: 2 хоста уже в списке')).toBeVisible();
  await expect(sidebar.getByRole('treeitem', { name: 'web1' })).toHaveCount(1);
});

test('Домой: quick connect opens a saved server, an unknown address the new-server form', async ({
  page,
}) => {
  await openApp(page);
  await main(page).getByRole('button', { name: 'Импорт из ~/.ssh/config' }).click();
  const quick = main(page).getByRole('textbox', { name: 'Адрес сервера: user@host:port' });

  await quick.fill('admin@new.example.com:2200');
  await quick.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Новый сервер' });
  await expect(dialog.getByLabel('Хост')).toHaveValue('new.example.com');
  await expect(dialog.getByLabel('Порт')).toHaveValue('2200');
  await expect(dialog.getByLabel('Пользователь')).toHaveValue('admin');
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialog).toBeHidden();

  await quick.fill('web1');
  await quick.press('Enter');
  await expect(page.getByRole('tab', { name: 'Домой' })).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByRole('tab', { name: 'web1' })).toHaveAttribute('aria-selected', 'true');
  const ssh = (await ipcCalls(page)).filter((c) => c.cmd === 'session_open_ssh');
  expect(ssh).toHaveLength(1);
  expect(ssh[0]?.args).toMatchObject({ credentials: null });
});
