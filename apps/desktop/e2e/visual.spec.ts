import type { Page } from '@playwright/test';

import { expect, openApp, test } from './support/app';

/**
 * Opt-in screenshots (`@visual`, project `visual`, see playwright.config.ts):
 * Домой, Все серверы and Settings → Вид, in both themes. Baselines are per
 * machine, kept out of git; record them on a build you trust with
 * `--update-snapshots`, then compare after a change.
 */

const THEMES = ['dark', 'light'] as const;

async function settle(page: Page) {
  // Inter is bundled (@fontsource): wait until it is in use, not a fallback.
  await page.evaluate('document.fonts.ready.then(() => true)');
  // Nothing focused: no ring that depends on what the boot happened to focus.
  await page.evaluate('document.activeElement && document.activeElement.blur()');
}

for (const theme of THEMES) {
  test.describe(`${theme} theme @visual`, () => {
    test(`Домой @visual`, async ({ page }) => {
      await openApp(page, { settings: { theme } });
      await expect(page.getByRole('main').getByText('Серверов пока нет')).toBeVisible();
      await settle(page);
      await expect(page).toHaveScreenshot(`home-${theme}.png`);
    });

    test(`Все серверы @visual`, async ({ page }) => {
      await openApp(page, { settings: { theme } });
      await page
        .getByRole('complementary', { name: 'Боковая панель' })
        .getByText('Все серверы')
        .click();
      await expect(page.getByRole('main').getByText('0 серверов')).toBeVisible();
      await settle(page);
      await expect(page).toHaveScreenshot(`servers-${theme}.png`);
    });

    test(`Настройки → Внешний вид @visual`, async ({ page }) => {
      await page.addInitScript(() =>
        globalThis.localStorage.setItem('jafari-terminal.settings.pane', 'appearance'),
      );
      await openApp(page, { window: 'settings', settings: { theme } });
      await expect(page.getByRole('radiogroup', { name: 'Тема' })).toBeVisible();
      await settle(page);
      await expect(page).toHaveScreenshot(`settings-appearance-${theme}.png`);
    });
  });
}
