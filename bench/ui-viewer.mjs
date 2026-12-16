// Drives the real VS Code UI (Playwright over CDP) through the table viewer: open tables from the tree, scroll, jump, select,
// copy, resize columns, read values, switch themes; takes screenshots and measures wheel scrolling.
// Usage: node bench/ui-viewer.mjs [out=<dir>]   (needs the dbx-spike containers, bench_rows, the edge schema and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { audit, describe } from './axe.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-viewer');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-viewer-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'dbx.connections': [{ id: 'ui-pg', name: 'UI Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

const port = 9334;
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
    '--skip-release-notes', '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--password-store=basic', `--remote-debugging-port=${port}`,
  ],
  { stdio: 'ignore' },
);
const closeApp = () => killTree(child);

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

const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => m.type() === 'error' && !/AgentHostCustomizationMarketplace|policy-context-unavailable|Canceled: Canceled/.test(m.text()) && problems.push(`console: ${m.text().slice(0, 300)}`));

const results = {};
const check = (name, ok, detail = '') => {
  results[name] = ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`);
};
const shot = async (name) => {
  await page.waitForTimeout(400);
  // (a picture is not worth the run: when the window does not draw one in time the checks go on)
  await page.screenshot({ path: join(shots, `${name}.png`), timeout: 15_000 }).then(
    () => console.log(`screenshot ${name}`),
    (err) => console.log(`screenshot ${name} not taken: ${String(err.message).split('\n')[0]}`),
  );
};
const palette = async (command) => {
  await page.keyboard.press('F1');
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
const row = (text) => page.locator('.sidebar .monaco-list-row', { hasText: text }).first();
const expand = async (text, next) => {
  await row(text).click();
  await page.keyboard.press('ArrowRight');
  await row(next).waitFor({ timeout: 30_000 });
};
const viewer = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
const text = async (selector) => ((await viewer().locator(selector).first().textContent({ timeout: 5000 }).catch(() => '')) ?? '').trim();
const gutter = async () => (await viewer().locator('.dbx-grow:visible').allTextContents()).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
const settled = async (what) => {
  // Opening a table replaces the webview frame: a wait that started on the old frame dies with it, so it is retried on the new one.
  for (let i = 0; i < 20; i++) {
    try {
      await viewer().locator('.dbx-hcell').first().waitFor({ timeout: 10_000 });
      break;
    } catch (e) {
      if (i === 19 || !/Target page|context or browser has been closed|Frame was detached/.test(String(e?.message ?? e))) throw e;
      await page.waitForTimeout(250);
    }
  }
  await page.waitForFunction(() => true); // let the page breathe
  for (let i = 0; i < 200; i++) {
    // Pool rows that were scrolled out of use are hidden but keep their old classes: only what can be seen counts.
    const loading = await viewer().locator('.dbx-loading:visible').count();
    const cells = await viewer().locator('.dbx-cell:not(.dbx-loading):visible').count();
    if (cells > 0 && loading === 0) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`rows did not load: ${what}`);
};
const openFromTree = async (name, what = name) => {
  await row(name).click(); // a click on a table opens it in a preview tab
  await settled(what);
};

try {
  await palette('View: Show DBX');
  await row('UI Postgres').waitFor({ timeout: 30_000 });
  await row('UI Postgres').click();
  await page.keyboard.press('ArrowRight');
  // no stored password yet: VS Code asks (the text goes in once it is the password prompt that is showing, not a palette that is closing)
  const passwordPrompt = page.locator('.quick-input-widget', { hasText: 'Password for' });
  await passwordPrompt.waitFor({ state: 'visible', timeout: 20_000 });
  await passwordPrompt.locator('input').fill(env.DBX_PG_PASSWORD);
  await page.keyboard.press('Enter');
  await row('public').waitFor({ timeout: 30_000 });
  await expand('public', 'Tables');
  await expand('Tables', 'bench_rows');

  // ---- the 10M-row table ----
  const t0 = Date.now();
  await openFromTree('bench_rows');
  console.log(`bench_rows: click to first rows on screen: ${Date.now() - t0} ms`);
  await shot('30-viewer-open');
  const bars = await viewer().locator('.dbx-viewport').evaluate((el) => ({
    webkitWidth: getComputedStyle(el, '::-webkit-scrollbar').width,
    scrollbarWidth: getComputedStyle(el).scrollbarWidth,
    scrollbarColor: getComputedStyle(el).scrollbarColor,
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
  }));
  console.log('scrollbar style', JSON.stringify(bars));
  // VS Code colours webview scrollbars itself (the standard scrollbar-color, inherited from the page), strict CSP or not.
  check('scrollbars follow the theme', /^rgba?\(/.test(bars.scrollbarColor), JSON.stringify(bars));
  const tabs = await page.locator('.tabs-container .tab .label-name').allTextContents();
  check('tab is labelled with the table name', tabs.includes('bench_rows'), JSON.stringify(tabs));
  check('footer shows the estimate', /^~?[\d,. ]+ rows$/.test(await text('.dbx-foot-rows')), await text('.dbx-foot-rows'));
  check('row numbers start at 1', (await gutter())[0] === 1, JSON.stringify((await gutter()).slice(0, 5)));
  check('header has the key icon on id', (await viewer().locator('.dbx-hcell .dbx-key').count()) >= 1);

  await viewer().locator('[data-action="goto"]').click();
  await shot('31-goto-box');
  await page.keyboard.type('5,000,000');
  await page.keyboard.press('Enter');
  await settled('after go to row');
  const near = await gutter();
  check('go to row 5,000,000 shows rows around it', near[0] <= 5_000_000 && near.at(-1) >= 5_000_000, JSON.stringify([near[0], near.at(-1)]));
  check('footer names the active row', (await text('.dbx-foot-pos')).startsWith('Row 5,000,000'), await text('.dbx-foot-pos'));
  await shot('32-after-goto');

  // Wheel scrolling, the way a user does it: frames per second while the content changes under the pointer.
  const box = await viewer().locator('.dbx-viewport').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const fpsPromise = viewer().locator('.dbx-grid').evaluate(
    (el) =>
      new Promise((resolve) => {
        const deltas = [];
        let last = performance.now();
        const t0 = last;
        const tick = (t) => {
          deltas.push(t - last);
          last = t;
          if (t - t0 < 3000) requestAnimationFrame(tick);
          else {
            const sorted = [...deltas].sort((a, b) => a - b);
            resolve({ fps: deltas.length / ((t - t0) / 1000), p95: sorted[Math.floor(sorted.length * 0.95)], max: sorted.at(-1) });
          }
        };
        requestAnimationFrame(tick);
      }),
  );
  const before = (await gutter())[0];
  for (let i = 0; i < 90; i++) {
    await page.mouse.wheel(0, 360);
    await page.waitForTimeout(16);
  }
  const fps = await fpsPromise;
  await settled('after wheel scrolling');
  const after = (await gutter())[0];
  console.log(`wheel scrolling: ${fps.fps.toFixed(1)} fps, p95 frame ${fps.p95.toFixed(1)} ms, max ${fps.max.toFixed(1)} ms, moved ${(after - before).toLocaleString('en')} rows`);
  check('the wheel moves the rows (about 16 per notch)', after - before > 1000, `${before} -> ${after}`);
  check('scrolling stays smooth (>= 50 fps)', fps.fps >= 50, JSON.stringify(fps));
  await shot('33-after-wheel');

  // Dragging the scrollbar thumb: the scroll range is proportional, so the middle of the bar is the middle of the table.
  const thumb0 = Date.now();
  await viewer().locator('.dbx-viewport').evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  });
  await page.waitForTimeout(100);
  await settled('after dragging the scrollbar to the middle');
  const middle = await gutter();
  console.log(`scrollbar to the middle: rows on screen after ${Date.now() - thumb0} ms`);
  const total = Number((await text('.dbx-foot-rows')).replace(/[^\d]/g, ''));
  check('the middle of the scrollbar is the middle of the table', Math.abs(middle[0] - total / 2) < total * 0.01, `${middle[0]} of ${total}`);

  // Ctrl+G is the viewer's, not the editor's "Go to Line".
  await page.keyboard.press('Escape');
  await viewer().locator('.dbx-grid').focus();
  await page.keyboard.press('Control+G');
  await page.waitForTimeout(600);
  check('Ctrl+G opens the go-to-row box', await viewer().locator('.dbx-goto').isVisible());
  check('and not the editor\'s Go to Line', !(await page.locator('.quick-input-widget').isVisible()));
  await page.keyboard.press('Escape');

  // Selection from the row-number gutter, then copy.
  // The first and last few rows are overscan, clipped by the viewport: pick rows from the middle of what is on screen.
  const rows = await gutter();
  const mid = Math.floor(rows.length / 2);
  const a = rows[mid - 2];
  const b = rows[mid + 2];
  await viewer().locator('.dbx-grow').filter({ hasText: new RegExp(`^${a}$`) }).first().click();
  await viewer().locator('.dbx-grow').filter({ hasText: new RegExp(`^${b}$`) }).first().click({ modifiers: ['Shift'] });
  await shot('34-selection');
  check('shift-click selects the rows between', (await text('.dbx-foot-pos')).includes(`${b - a + 1} selected`), await text('.dbx-foot-pos'));
  await page.keyboard.press('Control+C');
  await page.waitForTimeout(800);
  check('copy reports what it copied', (await text('.dbx-message')).startsWith(`Copied ${b - a + 1} rows`), await text('.dbx-message'));
  await page.keyboard.press('Escape');

  // Column resizing: drag, then double-click to fit.
  const handle = viewer().locator('.dbx-resize[data-col="1"]');
  const hb = await handle.boundingBox();
  const widthOf = async () => (await viewer().locator('.dbx-hcell').nth(1).boundingBox()).width;
  const w0 = await widthOf();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 + 90, hb.y + hb.height / 2, { steps: 6 });
  await page.mouse.up();
  const w1 = await widthOf();
  check('dragging the header edge widens the column', w1 > w0 + 60, `${w0} -> ${w1}`);
  await shot('35-resized');
  const hb2 = await handle.boundingBox();
  await page.mouse.dblclick(hb2.x + hb2.width / 2, hb2.y + hb2.height / 2);
  await page.waitForTimeout(300);
  const w2 = await widthOf();
  check('double-clicking the header edge fits the column to its values', Math.abs(w2 - w1) > 5, `${w1} -> ${w2}`);

  // The value panel.
  // Visible only: pooled rows that scrolled out of use keep their classes but are hidden (see settled()).
  await viewer().locator('.dbx-cell:not(.dbx-loading):visible').nth(3).click();
  await page.keyboard.press('Alt+Enter'); // plain Enter edits a cell that can be edited
  await viewer().locator('.dbx-peek').waitFor({ state: 'visible' });
  await shot('36-value-panel');
  check('Alt+Enter opens the value panel', (await text('.dbx-peek-title')).includes(' · row '), await text('.dbx-peek-title'));

  // The value panel's top edge resizes it: dragging up raises it, dragging down lowers it, double-clicking resets it.
  const panelHeight = async () => Math.round((await viewer().locator('.dbx-peek').boundingBox()).height);
  const panelEdge = viewer().locator('.dbx-peek-resize');
  const ph0 = await panelHeight();
  let edge = await panelEdge.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2 - 100, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const ph1 = await panelHeight();
  check('dragging the top edge of the value panel up makes it taller', ph1 > ph0 + 60, `${ph0} -> ${ph1}`);
  edge = await panelEdge.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2 + 50, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const ph2 = await panelHeight();
  check('dragging it down lowers the value panel', ph2 < ph1 - 30, `${ph1} -> ${ph2}`);
  edge = await panelEdge.boundingBox();
  await page.mouse.dblclick(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.waitForTimeout(150);
  check('double-clicking the edge resets the value panel', Math.abs((await panelHeight()) - 190) <= 2, await panelHeight());
  await page.keyboard.press('Escape');
  check('Escape closes it', !(await viewer().locator('.dbx-peek').isVisible()));

  // ---- the edge tables, one screenshot each ----
  await row('bench_rows').click();
  await page.keyboard.press('ArrowLeft');
  await row('public').click();
  await page.keyboard.press('ArrowLeft');
  await expand('edge', 'Tables');
  await expand('Tables', 'no_key');
  await openFromTree('no_key');
  await shot('40-no-key-banner');
  check('a table without a key shows the warning', (await viewer().locator('.dbx-banner').isVisible()) && /no primary or unique key/.test(await text('.dbx-banner')));
  await openFromTree('long_values');
  await shot('41-long-values');
  check('long values end with an ellipsis in the grid', (await viewer().locator('.dbx-cell', { hasText: '…' }).count()) > 0);
  await openFromTree('types_zoo');
  await shot('42-types');
  await openFromTree('wide');
  await shot('43-wide');
  await page.keyboard.press('End');
  await page.waitForTimeout(400);
  await shot('44-wide-last-column');
  await row('empty_table').click();
  await viewer().locator('.dbx-overlay').waitFor({ state: 'visible', timeout: 30_000 });
  await shot('45-empty');
  check('an empty table says so', /no rows/.test(await text('.dbx-overlay')));

  // ---- themes ----
  await openFromTree('composite_pk');
  for (const [theme, name] of [['Default Light Modern', '50-light'], ['Default High Contrast', '51-high-contrast'], ['Default High Contrast Light', '51-high-contrast-light'], ['Default Dark Modern', '52-dark']]) {
    settings['workbench.colorTheme'] = theme;
    saveSettings();
    await page.waitForTimeout(2500);
    await shot(name);
    const found = await audit(page);
    check(`the table viewer has no accessibility violations (${name})`, found.length === 0, describe(found));
  }
  // Reloading the window restores the tab: the address in the tab is enough to open the table again.
  await palette('Developer: Reload Window');
  await page.waitForTimeout(4000);
  for (let i = 0; i < 60; i++) {
    const fresh = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench') && !p.isClosed());
    if (fresh) page = fresh;
    if (await page.locator('.monaco-workbench').count().catch(() => 0)) break;
    await page.waitForTimeout(500);
  }
  await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
  await settled('after reloading the window');
  const restored = await page.locator('.tabs-container .tab .label-name').allTextContents();
  check('after reloading the window the table tab is back and its rows load', restored.includes('composite_pk') && (await viewer().locator('.dbx-cell:not(.dbx-loading):visible').count()) > 0, JSON.stringify(restored));
  await shot('60-after-reload');

  // The workbench logs plenty that is not ours (extension proposals, deprecation notices): only our own files count.
  const jsErrors = problems.filter((p) => /table-viewer|dbx|vscode-webview/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
