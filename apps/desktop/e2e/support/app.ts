import { test as base, expect, type Page } from '@playwright/test';

/**
 * Boots the app in the page with the fake core (`src/test/e2eBoot.ts`): the
 * real index.html, with the boot module put before `main.tsx`, so it runs
 * first (module scripts run in document order).
 */
const BOOT = '<script type="module" src="/src/test/e2eBoot.ts"></script>';
const MAIN = /<script type="module" src="\/src\/main\.tsx[^"]*"><\/script>/;

/** What `window.__e2e` (e2eBoot.ts) gives the suite; tests run under Node types, no DOM. */
interface E2eHandle {
  label: string;
  calls(): { cmd: string; args: unknown }[];
  unknownCommands(): string[];
  settings(): Record<string, unknown>;
  emitCore(event: unknown): Promise<void>;
}

/**
 * The page's globals as `page.evaluate` sees them. The callbacks below are
 * sent to the page as source text, so each names `globalThis` itself.
 */
type PageGlobals = typeof globalThis & { __e2e: E2eHandle };

export type AppWindow = 'main' | 'settings' | 'diagnostics';

export interface OpenOptions {
  /** Which window's root the page boots (the Tauri window label). */
  window?: AppWindow;
  /** Settings the fake core starts with on the first load (kept across reloads). */
  settings?: Record<string, unknown>;
}

async function injectBoot(page: Page) {
  await page.route(
    (url) => url.pathname === '/' || url.pathname === '/index.html',
    async (route) => {
      const response = await route.fetch();
      const html = await response.text();
      if (!MAIN.test(html)) throw new Error('e2e: index.html has no /src/main.tsx script');
      await route.fulfill({ response, body: html.replace(MAIN, (main) => `${BOOT}\n${main}`) });
    },
  );
}

/** Opens a window of the app; resolves once its root has rendered. */
export async function openApp(page: Page, options: OpenOptions = {}) {
  await injectBoot(page);
  if (options.settings) {
    // Only before the first load: a reload keeps what the app saved since.
    await page.addInitScript((seed) => {
      const key = 'jafari-terminal.e2e.settings';
      if (globalThis.localStorage.getItem(key) === null) globalThis.localStorage.setItem(key, seed);
    }, JSON.stringify(options.settings));
  }
  const window = options.window ?? 'main';
  await page.goto(window === 'main' ? '/' : `/?window=${window}`);
  await expect(page.locator('#root > *').first()).toBeVisible();
}

/** IPC calls the page has made so far (`cmd` and plain-data `args`). */
export function ipcCalls(page: Page) {
  return page.evaluate(() => (globalThis as PageGlobals).__e2e.calls());
}

/** Delivers a core event to the page, as the Rust core would. */
export function emitCoreEvent(page: Page, event: Record<string, unknown>) {
  return page.evaluate((e) => (globalThis as PageGlobals).__e2e.emitCore(e), event);
}

/** The fake core's current settings. */
export function coreSettings(page: Page) {
  return page.evaluate(() => (globalThis as PageGlobals).__e2e.settings());
}

/** Commands the fake core answered only with a default (not modelled). */
export function unknownCommands(page: Page) {
  return page.evaluate(() => (globalThis as PageGlobals).__e2e.unknownCommands());
}

/**
 * The suite's `test`: fails a test whose page threw (an uncaught error or a
 * rejected promise nobody handled), so a crash is never a silent pass.
 */
export const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await use(errors);
      expect(errors, 'uncaught errors in the page').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
