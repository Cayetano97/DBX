// Drives the real VS Code UI over the color themes and the Pinned section of the tree.
// Usage: node bench/ui-theme.mjs [out=<dir>] [pg=1]
//   without pg=1 it needs nothing but a built extension (an offline connection is enough for the icons and the pages);
//   with pg=1 it also needs the dbx-spike-pg container, and goes through pinning and unpinning a table.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { audit, describe } from './axe.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-theme');
mkdirSync(shots, { recursive: true });
const withPg = args.pg === '1';
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const env = withPg ? Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) : {};

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-theme-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
const userDir = join(scratch, 'user', 'User');
mkdirSync(userDir, { recursive: true });
// the folder of custom themes of the extension (publisher.name of package.json), made before VS Code starts
// VS Code names the storage folder by the lowercased extension id: on a case-sensitive file system
// the mixed-case folder would be a different directory that the extension never reads.
const themesDir = join(userDir, 'globalStorage', `${pkg.publisher}.${pkg.name}`.toLowerCase(), 'themes');
mkdirSync(themesDir, { recursive: true });
const mine = (background) => ({ name: 'Mine', theme: { background, text: '#f2f2f2', primary: '#ff8800' } });
writeFileSync(join(themesDir, 'mine.json'), JSON.stringify(mine('#102030')));
writeFileSync(
  join(userDir, 'settings.json'),
  JSON.stringify({
    'window.dialogStyle': 'custom',
    'workbench.colorTheme': 'Default Dark Modern',
    'dbx.theme': 'tokyonight',
    'dbx.connections': [{ name: 'Offline', engine: 'pg', host: '127.0.0.1', port: 1, database: 'x', user: 'u' }],
  }),
);

const port = 9336;
const child = spawn(
  executablePath,
  [
    workspace,
    `--extensionDevelopmentPath=${root}`,
    `--user-data-dir=${join(scratch, 'user')}`,
    `--extensions-dir=${join(scratch, 'ext')}`,
    '--disable-extensions',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--password-store=basic', `--remote-debugging-port=${port}`,
  ],
  { stdio: 'ignore' },
);
const stop = () => killTree(child);

let browser;
for (let i = 0; i < 60 && !browser; i++) {
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
if (!browser) throw new Error('could not attach to VS Code');
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench'));
  if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
}
if (!page) throw new Error('workbench window not found');
await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
};
const shot = async (name) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, `${name}.png`), timeout: 15_000 }).then(
    () => console.log(`screenshot ${name}`),
    (err) => console.log(`screenshot ${name} not taken: ${String(err.message).split('\n')[0]}`),
  );
};
const palette = async (command) => {
  // a fresh window sometimes ignores the first key it is given: ask again
  for (let attempt = 0; attempt < 3; attempt++) {
    // (and the keys of a webview that has the focus do not always reach the window: take the focus to the status bar first)
    await page.locator('.part.statusbar').click({ position: { x: 700, y: 10 }, timeout: 3000 }).catch(() => {});
    await page.keyboard.press('F1');
    if (await page.waitForSelector('.quick-input-widget', { state: 'visible', timeout: 4000 }).then(() => true, () => false)) break;
  }
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  await page.locator('.quick-input-widget input').first().click();
  await page.keyboard.type(command);
  // On a cold start the extension's commands may not be registered yet when the palette opens:
  // reopen it and retype a few times instead of failing on the first miss.
  // View commands were renamed in current VS Code: "View: Show X" is now "<view>: Focus on <view> View",
  // and the view's name is not always the container's title (the view "Results" lives in the container
  // "DBX Results"), so typing the old label can filter the new row out entirely: also try the focus phrasing.
  const showView = command.match(/^View: Show (.+)$/)?.[1];
  const viewWord = showView?.split(' ').pop();
  const wanted = [command];
  if (showView) wanted.push(`${showView}: Focus on ${showView} View`, `Focus on ${showView} View`, `Focus on ${viewWord} View`, `${viewWord}: Focus on ${viewWord} View`);
  const wantedPattern = new RegExp(wanted.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
  const queries = showView ? [command, command, `Focus on ${viewWord} View`, viewWord, command] : [command];
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const rows = page.locator('.quick-input-widget .monaco-list-row', { hasText: wantedPattern });
      await rows.first().waitFor({ timeout: 5000 });
      // Click the row itself: Enter runs the highlighted row, which is not always the first row in
      // the DOM, and an exact label beats a longer one that merely contains the command.
      const labels = await rows.evaluateAll((els) => els.map((el) => (el.textContent ?? '').trim()));
      const exactAt = labels.findIndex((t) => wanted.includes(t));
      await rows.nth(exactAt >= 0 ? exactAt : 0).click({ timeout: 5000 });
      return;
    } catch {
      if (attempt === 9) throw new Error(`command not found in palette: ${command}`);
      await page.keyboard.press('Escape');
      await page.keyboard.press('F1');
      await page.waitForSelector('.quick-input-widget', { state: 'visible' });
      await page.locator('.quick-input-widget input').first().click();
      await page.keyboard.type(queries[Math.min(attempt + 1, queries.length - 1)]);
    }
  }
};
/** Runs a DBX command that opens a picker, types what filters it to one entry, and takes it. */
const pick = async (command, entry) => {
  await palette(command);
  // the picker has its own title: until it shows, what is on screen is still the command palette and typing would go to it
  const title = 'DBX color theme';
  await page.waitForFunction((t) => document.querySelector('.quick-input-title')?.textContent === t, title, { timeout: 30_000 });
  await page.waitForTimeout(300);
  await page.keyboard.type(entry);
  // Click the row itself: a blind Enter takes whichever row is highlighted, which is not always
  // the one the typed filter was meant to land on (the rows are in the DOM before a keystroke lands).
  const rows = page.locator('.quick-input-widget .monaco-list-row', { hasText: entry });
  await rows.first().waitFor({ timeout: 10_000 });
  const labels = await rows.evaluateAll((els) => els.map((el) => (el.textContent ?? '').trim()));
  const exactAt = labels.findIndex((t) => t === entry || t.startsWith(entry));
  await rows.nth(exactAt >= 0 ? exactAt : 0).click({ timeout: 5000 });
  await page.waitForTimeout(500);
};
/** Switches the editor's own color theme by writing the scratch profile's settings.json — the file VS Code itself persists the choice to (driving the theme picker by keyboard is flaky: an Enter meant for the picker can land on the marketplace entry). */
const editorTheme = async (name) => {
  const file = join(userDir, 'settings.json');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  settings['workbench.colorTheme'] = name;
  writeFileSync(file, JSON.stringify(settings, null, 2));
  await page.waitForTimeout(1000);
};
/** Takes an entry of the context menu that is open: points at it, waits until the menu has it selected, and presses Enter. */
const menuItem = async (label) => {
  const item = page.locator('.monaco-menu .action-label', { hasText: label }).first();
  await item.hover();
  await page.waitForFunction((el) => el.closest('.action-item')?.classList.contains('focused'), await item.elementHandle(), { timeout: 5000 }).catch(() => {});
  await page.keyboard.press('Enter');
};
const row = (text) => page.locator('.sidebar .monaco-list-row', { hasText: text }).first();

/** The page of the Results view: the frame that holds the page itself, not the one that holds the frame. */
async function resultsFrame() {
  for (let i = 0; i < 40; i++) {
    for (const frame of page.frames()) {
      if (!frame.url().startsWith('vscode-webview://')) continue;
      try {
        if ((await frame.locator('iframe#active-frame').count()) === 0 && (await frame.locator('.dbx-r-status').count()) > 0) return frame;
      } catch {
        // a frame that is being replaced
      }
    }
    await page.waitForTimeout(250);
  }
  throw new Error('the results page did not show up');
}
const pageColors = (frame) =>
  frame.evaluate(() => {
    const css = getComputedStyle(document.body);
    return {
      background: css.getPropertyValue('--vscode-editor-background').trim(),
      button: css.getPropertyValue('--vscode-button-background').trim(),
      painted: css.backgroundColor,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      first: document.getElementById('dbx-theme') !== null,
      adopted: document.adoptedStyleSheets.length,
    };
  });
const rgb = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
};
const until = async (read, ok, ms = 8000) => {
  const end = Date.now() + ms;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (ok(value)) return value;
    await page.waitForTimeout(200);
  }
  return value;
};
/** What the tree's icon of a row is drawn with: the image the row's icon asks for, decoded. */
const iconOf = (text) =>
  row(text).evaluate((el) => {
    const node = el.querySelector('.custom-view-tree-node-item-icon');
    if (!node) return { found: false };
    const image = getComputedStyle(node).backgroundImage;
    // the computed value is url("…") with the quotes inside escaped; the data of the image is what follows the first comma
    const start = image.indexOf('data:image/svg+xml');
    const end = image.lastIndexOf('")');
    let svg = '';
    if (start >= 0 && end > start) {
      try {
        svg = decodeURIComponent(image.slice(start, end).replaceAll('\\"', '"').split(',').slice(1).join(','));
      } catch {
        svg = image.slice(start, end);
      }
    }
    return { found: true, image: image.slice(0, 60), svg };
  });

try {
  await palette('View: Show DBX');
  await row('Offline').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800);
  await shot('01-tree-tokyonight');

  // ---- the connection's icon is its engine's logo, in brand colours (desaturated while disconnected) ----
  // A DBX colour theme recolours the tree's own codicons and the pages, but never a brand logo: PostgreSQL stays blue.
  const icon = await iconOf('Offline');
  check('the connection icon is the engine logo image', icon.found && icon.svg.startsWith('<svg'), icon.image);
  check('and it is PostgreSQL blue desaturated for a disconnected connection (#637c92), not currentColor', icon.svg.includes('fill="#637c92"') && !icon.svg.includes('currentColor'), icon.svg.match(/fill="(#[0-9a-f]+)"/)?.[1]);

  // ---- a page opens already in the theme ----
  await palette('View: Show DBX Results');
  let frame = await resultsFrame();
  let now = await until(() => pageColors(frame), (c) => c.background !== '');
  check('the results page has the theme’s background from its first paint (style in the page)', now.background === '#1a1b26' && now.first && now.adopted === 0, JSON.stringify(now));
  check('and paints with it', now.painted === rgb('#1a1b26'), now.painted);
  check('color-scheme follows the theme', now.scheme === 'dark', now.scheme);
  await shot('02-results-tokyonight');

  // ---- changing the theme changes an open page, with no reload ----
  await pick('DBX: Select Color Theme…', 'Gruvbox');
  now = await until(() => pageColors(frame), (c) => c.background === '#282828');
  check('picking a theme recolors the open page', now.background === '#282828' && now.button === '#83a598', JSON.stringify(now));
  check('by a stylesheet the page adopts (the first one is dropped)', now.adopted === 1 && !now.first, JSON.stringify(now));
  const gruvIcon = await iconOf('Offline');
  check('and the engine logo does not change with the DBX theme (brand colours stay brand colours)', gruvIcon.svg === icon.svg && gruvIcon.svg.includes('#637c92'), gruvIcon.svg.match(/fill="(#[0-9a-f]+)"/)?.[1]);
  await shot('03-gruvbox-dark');

  // ---- the same theme follows the editor: light colors under a light editor theme, dark under a dark one ----
  await editorTheme('Default Light Modern');
  now = await until(() => pageColors(frame), (c) => c.background === '#fbf1c7');
  check('the theme follows the editor to its light colors', now.background === '#fbf1c7' && now.scheme === 'light', JSON.stringify(now));
  await shot('04-gruvbox-light');
  const light = await audit(page);
  check('the page has no accessibility finding in a light theme', light.length === 0, describe(light));

  await editorTheme('Default Dark Modern');
  now = await until(() => pageColors(frame), (c) => c.background === '#282828');
  check('and back to its dark colors under a dark editor', now.background === '#282828' && now.scheme === 'dark', JSON.stringify(now));

  // ---- a theme with one set of colors keeps it under any editor theme ----
  await pick('DBX: Select Color Theme…', 'Monokai');
  now = await until(() => pageColors(frame), (c) => c.background === '#272822');
  check('a theme with one set of colors keeps it', now.background === '#272822' && now.scheme === 'dark', JSON.stringify(now));

  // ---- every theme in the page: the colors it gets are the ones it says ----
  for (const [name, background] of [['Dracula', '#282a36'], ['Nord', '#2e3440'], ['Catppuccin Macchiato', '#24273a'], ['Pine', '#191724']]) {
    await pick('DBX: Select Color Theme…', name);
    now = await until(() => pageColors(frame), (c) => c.background === background);
    check(`${name} theme paints the page`, now.background === background, now.background);
  }
  const dark = await audit(page);
  check('the page has no accessibility finding in a dark theme', dark.length === 0, describe(dark));

  // ---- a custom theme, and editing it while it is on ----
  await pick('DBX: Select Color Theme…', 'Mine');
  now = await until(() => pageColors(frame), (c) => c.background === '#102030');
  check('a theme of the custom folder can be picked', now.background === '#102030' && now.button === '#ff8800', JSON.stringify(now));
  await shot('05-custom-theme');
  writeFileSync(join(themesDir, 'mine.json'), JSON.stringify(mine('#203010')));
  now = await until(() => pageColors(frame), (c) => c.background === '#203010', 12_000);
  check('saving the file changes the page without a reload', now.background === '#203010', JSON.stringify(now));
  writeFileSync(join(themesDir, 'broken.json'), '{ not json');
  await page.waitForTimeout(1500);
  now = await pageColors(frame);
  check('a broken file next to it changes nothing', now.background === '#203010', JSON.stringify(now));

  // ---- back to the editor's colors ----
  await pick('DBX: Select Color Theme…', 'Editor colors');
  now = await until(() => pageColors(frame), (c) => c.background !== '#203010');
  check('"Editor colors" gives the page back to the editor’s theme', now.adopted === 0 && !now.first && now.background !== '#203010' && now.background !== '', JSON.stringify(now));
  const plain = await iconOf('Offline');
  check('and the connection keeps its engine logo (only the tree codicons go back to the editor theme)', plain.found && plain.svg.includes('#637c92'), plain.image);
  await shot('06-editor-colors');

  if (withPg) {
    await pinning();
  }
} catch (err) {
  failed++;
  console.log(`FAIL the run stopped: ${String(err.stack ?? err).split('\n').slice(0, 4).join(' | ')}`);
  await shot('zz-failure');
} finally {
  console.log(failed === 0 ? 'ALL OK' : `${failed} FAILED`);
  stop();
  process.exitCode = failed === 0 ? 0 : 1;
}

// ---- pinning, against a real database ----
async function pinning() {
  const answer = async (step, text) => {
    await page.waitForFunction(([n]) => document.querySelector('.quick-input-title')?.textContent?.includes(`(${n}/8)`), [step], { timeout: 30_000 });
    await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
    await page.keyboard.press('Control+A');
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  const waitStep = (n) => page.waitForFunction(([step]) => document.querySelector('.quick-input-title')?.textContent?.includes(`(${step}/8)`), [n], { timeout: 30_000 });
  await palette('DBX: Add Connection');
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  // The engine pick carries no step counter: the questions after it are 1..8, advanced options last.
  // Click PostgreSQL's row itself, for the same reason pick() does not press a blind Enter.
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'PostgreSQL' }).first().click({ timeout: 30_000 });
  await answer(1, '127.0.0.1');
  await answer(2, '55432');
  await answer(3, 'dbx');
  await answer(4, 'dbx');
  await waitStep(5);
  await page.keyboard.type(env.DBX_PG_PASSWORD);
  await page.keyboard.press('Enter');
  await waitStep(6);
  await page.keyboard.press('Enter');
  await answer(7, 'UI Postgres');
  await waitStep(8);
  await page.keyboard.press('Enter'); // advanced options: Done
  await row('UI Postgres').waitFor({ timeout: 30_000 });
  const expand = async (text, next) => {
    await row(text).click();
    await page.keyboard.press('ArrowRight');
    await row(next).waitFor({ timeout: 30_000 });
  };
  await expand('UI Postgres', 'public');
  check('no Pinned section while nothing is pinned', (await page.locator('.sidebar .monaco-list-row', { hasText: 'Pinned' }).count()) === 0);
  await expand('public', 'Tables');
  await expand('Tables', 'bench_rows');
  await row('bench_rows').click({ button: 'right' });
  await page.waitForSelector('.context-view .action-label, .monaco-menu .action-label', { timeout: 10_000 });
  const menu = (await page.locator('.monaco-menu .action-label').allTextContents()).map((t) => t.trim());
  check('the context menu of a table offers Pin and not Unpin', menu.includes('Pin') && !menu.includes('Unpin'), menu.join(' | '));
  await menuItem(/^Pin$/);
  await row('Pinned').waitFor({ timeout: 10_000 });
  const y = async (text) => (await row(text).boundingBox())?.y ?? -1;
  const schemaRows = await page.locator('.sidebar .monaco-list-row', { hasText: /^public$/ }).count();
  check('a Pinned section appears', (await row('Pinned').count()) === 1);
  check('below the schemas', (await y('Pinned')) > (await y('public')), `${await y('Pinned')} vs ${await y('public')}`);
  const pinnedRow = page.locator('.sidebar .monaco-list-row', { hasText: 'bench_rows' }).last();
  await pinnedRow.waitFor({ timeout: 10_000 });
  const text = (await pinnedRow.textContent()) ?? '';
  check('it lists the table with its schema and size', text.includes('bench_rows') && text.includes('public') && /rows/.test(text), text.replace(/\s+/g, ' ').trim());
  check('the section is open by itself', (await page.locator('.sidebar .monaco-list-row', { hasText: 'bench_rows' }).count()) === 2, `${schemaRows} schema rows`);
  await shot('07-pinned');
  await pinnedRow.click({ button: 'right' });
  await page.waitForSelector('.monaco-menu .action-label', { timeout: 10_000 });
  const pinnedMenu = (await page.locator('.monaco-menu .action-label').allTextContents()).map((t) => t.trim());
  check('a pinned table offers Unpin, and still the rest (Open Table Data, Script as…)', pinnedMenu.includes('Unpin') && !pinnedMenu.includes('Pin') && pinnedMenu.includes('Open Table Data') && pinnedMenu.includes('Script as'), pinnedMenu.join(' | '));
  await shot('08-pinned-menu');
  await menuItem(/^Unpin$/);
  await page.waitForFunction(() => ![...document.querySelectorAll('.sidebar .monaco-list-row')].some((r) => r.textContent.includes('Pinned')), null, { timeout: 10_000 });
  check('unpinning the last one takes the section away', (await page.locator('.sidebar .monaco-list-row', { hasText: 'Pinned' }).count()) === 0);
}
