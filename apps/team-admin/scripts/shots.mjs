#!/usr/bin/env node
/**
 * Screenshots of the mocked console, for checking a layout by eye.
 *
 *   1. start the mocked build on a free port (NOT 5181, the shared demo port):
 *        pnpm --filter @jafari-terminal/team-admin exec vite --mode mocked --port 5191
 *   2. node apps/team-admin/scripts/shots.mjs --routes /groups,/members
 *
 * Every route is captured in each size × theme × language:
 *   <out>/<route>__<width>x<height>__<theme>__<lang>.png
 *
 * Options (all optional except --routes):
 *   --routes  /groups,/members        comma-separated paths (a query string is fine)
 *   --base    http://127.0.0.1:5191   the mocked dev server
 *   --out     apps/team-admin/.shots  output directory (git-ignored)
 *   --as      olga                    mock persona (`?mockAs=`): olga (owner), aigerim
 *                                     (auditor), alice (member) …; `none` = signed out
 *   --sizes   1440x900,1024x700
 *   --themes  light,dark
 *   --langs   ru,en                   ru | kk | en
 *   --sidebar auto                    auto | full | rail
 *   --click   'role=button[name="Add group"]'   a Playwright selector clicked before
 *                                     the shot (to capture a dialog); with several
 *                                     languages prefer a selector without text
 *   --name    groups-dialog           file name prefix instead of the route
 *   --full                            the whole scrolling page, not only the window
 *   --wait    700                     ms to wait after the page settles
 *
 * Playwright is not a dependency of this app: it is taken from apps/desktop (its
 * e2e tests), with the browsers already installed for it (`pnpm --filter
 * @jafari-terminal/desktop exec playwright install chromium` if they are not).
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const requireFromDesktop = createRequire(path.join(here, '../../desktop/package.json'));
const { chromium } = requireFromDesktop('@playwright/test');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key.slice(2)] = true;
    else {
      args[key.slice(2)] = next;
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const list = (value, fallback) =>
  String(value ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const routes = list(args.routes, '');
if (routes.length === 0) {
  console.error('Nothing to capture: pass --routes /groups,/members');
  process.exit(2);
}
const base = String(args.base ?? 'http://127.0.0.1:5191').replace(/\/+$/, '');
const out = path.resolve(String(args.out ?? path.join(here, '../.shots')));
const persona = String(args.as ?? 'olga');
const sizes = list(args.sizes, '1440x900,1024x700').map((s) => s.split('x').map(Number));
const themes = list(args.themes, 'light,dark');
const langs = list(args.langs, 'ru,en');
const sidebar = String(args.sidebar ?? 'auto');
const wait = Number(args.wait ?? 700);

const slug = (route) =>
  String(args.name ?? (route.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '-') || 'home'));

await mkdir(out, { recursive: true });
const browser = await chromium.launch();
let failed = 0;
try {
  for (const [width, height] of sizes) {
    for (const theme of themes) {
      for (const lang of langs) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 1,
          colorScheme: theme === 'dark' ? 'dark' : 'light',
          locale: { ru: 'ru-RU', kk: 'kk-KZ', en: 'en-US' }[lang] ?? 'en-US',
        });
        // The app reads these before its first frame (app/theme.ts, i18n, app/shell.tsx).
        await context.addInitScript(
          ([themeValue, langValue, sidebarValue]) => {
            localStorage.setItem('jafari-team-admin.theme', themeValue);
            localStorage.setItem('jafari-team-admin.locale', langValue);
            if (sidebarValue === 'full' || sidebarValue === 'rail') {
              localStorage.setItem('jafari-team-admin.sidebar', sidebarValue);
            }
          },
          [theme, lang, sidebar],
        );
        const page = await context.newPage();
        page.on('pageerror', (error) => {
          failed += 1;
          console.error(`  page error: ${error.message}`);
        });
        for (const route of routes) {
          const url = new URL(base + route);
          if (persona !== 'none') url.searchParams.set('mockAs', persona);
          const file = path.join(out, `${slug(route)}__${width}x${height}__${theme}__${lang}.png`);
          try {
            await page.goto(url.href, { waitUntil: 'networkidle' });
            // Skeletons are gone when no `aria-busy` region is left (or after 5 s).
            await page
              .waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, {
                timeout: 5000,
              })
              .catch(() => {});
            if (typeof args.click === 'string') await page.locator(args.click).first().click();
            await page.waitForTimeout(wait);
            await page.screenshot({ path: file, fullPage: Boolean(args.full) });
            console.log(path.relative(process.cwd(), file));
          } catch (error) {
            failed += 1;
            console.error(`FAILED ${route} ${width}x${height} ${theme} ${lang}: ${error.message}`);
          }
        }
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
