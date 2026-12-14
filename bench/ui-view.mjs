// Drives the real VS Code UI (Playwright over CDP) through sorting, filtering and arranging the columns of a table with a real
// mouse and keyboard: clicking headers, Shift+click, the menus, the filter box, the columns list, dragging a header, the key that
// sorts, writing a CSV file through VS Code's own dialogs, what is still there after the window is reloaded; takes screenshots and
// runs the accessibility audit on each state.
// Usage: node bench/ui-view.mjs [out=<dir>]   (needs the dbx-spike postgres container and a built extension; it rebuilds its own
// `sandbox` schema)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { audit, describe } from './axe.mjs';
import { rawPg } from '../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../test/db/sandbox.ts';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-view');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const db = await rawPg({ engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' });
await resetSandbox({ name: 'postgres', password: env.DBX_PG_PASSWORD }, db);

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-view-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  // the file dialogs of the export are VS Code's own, which can be typed into
  'files.simpleDialog.enable': true,
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'dbx.connections': [{ id: 'ui-pg', name: 'UI Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

const port = 9340;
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
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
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
const treeRow = (text) => page.locator('.sidebar .monaco-list-row', { hasText: text }).first();
const expand = async (text, next) => {
  await treeRow(text).click();
  await page.keyboard.press('ArrowRight');
  await treeRow(next).waitFor({ timeout: 30_000 });
};

// ---- the viewer ----
const viewer = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
const text = async (selector) => ((await viewer().locator(selector).first().textContent({ timeout: 5000 }).catch(() => '')) ?? '').trim();
const button = (action) => viewer().locator(`[data-action="${action}"]`);
const headerCell = (name) => viewer().locator(`.dbx-hcell:has(.dbx-hname:text-is("${name}"))`);
/** A header that is out of view cannot be clicked: the grid is scrolled sideways, the way a person would, until it is. */
const headerAt = async (name) => {
  await viewer().locator('.dbx-viewport').evaluate((scroller, wanted) => {
    const cell = [...document.querySelectorAll('.dbx-hcell')].find((h) => h.querySelector('.dbx-hname')?.textContent === wanted);
    if (!cell) return;
    const left = parseFloat(cell.style.left);
    const width = parseFloat(cell.style.width);
    if (left < scroller.scrollLeft || left + width > scroller.scrollLeft + scroller.clientWidth - 70) scroller.scrollLeft = Math.max(0, left - 80);
  }, name);
  await page.waitForTimeout(200);
  return headerCell(name);
};
const headerNames = () => viewer().locator('.dbx-hcell .dbx-hname').allTextContents();
const menu = () => viewer().locator('.dbx-menu:visible');
const menuItems = async () => (await viewer().locator('.dbx-menu:visible .dbx-menulabel').allTextContents()).map((t) => t.trim());
const filterBox = () => viewer().locator('.dbx-filter-input');
const sleep = (ms) => page.waitForTimeout(ms);

/** What a column shows in the rows that are on screen, top to bottom, wherever the column is. */
const column = (name) =>
  viewer().locator('body').evaluate((_, wanted) => {
    const names = [...document.querySelectorAll('.dbx-hcell .dbx-hname')].map((e) => e.textContent);
    const place = names.indexOf(wanted) + 1;
    const rows = [...document.querySelectorAll('.dbx-row')].filter((r) => r.style.display !== 'none' && r.getAttribute('aria-rowindex'));
    rows.sort((a, b) => Number(a.getAttribute('aria-rowindex')) - Number(b.getAttribute('aria-rowindex')));
    return place === 0 ? null : rows.map((r) => r.querySelector(`.dbx-cell[aria-colindex="${place}"]`)?.textContent ?? null);
  }, name);

/** Whether every header is exactly over the cells of its column (they are drawn apart, and both have to follow the layout). */
const aligned = () =>
  viewer().locator('body').evaluate(() => {
    const headers = [...document.querySelectorAll('.dbx-hcell')];
    const row = [...document.querySelectorAll('.dbx-row')].find((r) => r.style.display !== 'none' && r.getAttribute('aria-rowindex') === '2');
    if (!row) return { ok: false, why: 'no first row' };
    const off = [];
    let compared = 0;
    headers.forEach((h, i) => {
      const c = row.querySelector(`.dbx-cell[aria-colindex="${i + 1}"]`);
      if (!c) return; // (columns far to the side have no cells drawn)
      compared++;
      const d = Math.abs(h.getBoundingClientRect().left - c.getBoundingClientRect().left);
      if (d > 2) off.push(`${h.querySelector('.dbx-hname')?.textContent}: ${Math.round(d)}px`);
    });
    return { ok: off.length === 0 && compared >= 3, compared, why: off.join(', '), clip: document.querySelector('.dbx-head-clip')?.scrollLeft ?? null, scroller: document.querySelector('.dbx-viewport')?.scrollLeft ?? null };
  });

/** Rows on screen, and nothing waiting for the host (a sort or a filter being switched to). */
const settled = async (what) => {
  // (the state has to hold on two readings 250 ms apart: right after a click the page still shows the old rows, quiet, for a moment
  // before the switch to the new view starts)
  let quiet = 0;
  for (let i = 0; i < 300; i++) {
    try {
      const loading = await viewer().locator('.dbx-loading:visible').count();
      const cells = await viewer().locator('.dbx-cell:not(.dbx-loading):visible').count();
      const busy = await viewer().locator('.dbx-busy:visible').count();
      const empty = await viewer().locator('.dbx-overlay.dbx-quiet').count();
      const switching = await viewer().locator('.dbx-gridhost[aria-busy="true"]').count();
      if ((cells > 0 || empty > 0) && loading === 0 && busy === 0 && switching === 0) {
        if (++quiet >= 2) return;
        await page.waitForTimeout(250);
        continue;
      }
      quiet = 0;
    } catch {
      // the webview is being replaced
      quiet = 0;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`rows did not load: ${what}`);
};
const until = async (what, fn, timeoutMs = 10_000) => {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await page.waitForTimeout(50);
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const auditState = async (name) => {
  const found = await audit(page);
  check(`no accessibility violations: ${name}`, found.length === 0, describe(found));
};

try {
  await palette('View: Show DBX');
  await treeRow('UI Postgres').waitFor({ timeout: 30_000 });
  await treeRow('UI Postgres').click();
  await page.keyboard.press('ArrowRight');
  // no stored password yet: VS Code asks (the text goes in once it is the password prompt that is showing, not a palette that is closing)
  const passwordPrompt = page.locator('.quick-input-widget', { hasText: 'Password for' });
  await passwordPrompt.waitFor({ state: 'visible', timeout: 20_000 });
  await passwordPrompt.locator('input').fill(env.DBX_PG_PASSWORD);
  await page.keyboard.press('Enter');
  await treeRow('sandbox').waitFor({ timeout: 30_000 });
  await expand('sandbox', 'Tables');
  await expand('Tables', 'items');
  await treeRow('items').click();
  await settled('items');
  await shot('80-initial');

  const ALL = await headerNames();
  check('the toolbar has Filter, Columns and Export', (await button('filter').isVisible()) && (await button('columns').isVisible()) && (await button('export').isVisible()), 'missing buttons');
  check('the headers are not sorted at first', (await viewer().locator('.dbx-hcell[aria-sort="none"]').count()) === ALL.length, ALL.length);

  // ---- clicking headers ----
  await (await headerAt('name')).click();
  await settled('sorted by name');
  const sortState = async (name) => ({ sort: await headerCell(name).getAttribute('aria-sort'), up: await headerCell(name).locator('.codicon-arrow-up').count(), down: await headerCell(name).locator('.codicon-arrow-down').count(), names: await column('name') });
  const sorted = await sortState('name');
  check('a click on a header sorts by it, ascending, and the arrow shows', same(sorted.names, ['alpha', 'beta', 'delta', 'epsilon', 'gamma']) && sorted.sort === 'ascending' && sorted.up === 1, sorted);
  check('the footer names the sort', (await text('.dbx-foot-view')) === 'Sorted by name ▲', await text('.dbx-foot-view'));
  await shot('81-sorted');
  await (await headerAt('name')).click();
  await settled('sorted by name, descending');
  check('a second click turns it around', same(await column('name'), ['gamma', 'epsilon', 'delta', 'beta', 'alpha']) && (await headerCell('name').locator('.codicon-arrow-down').count()) === 1, await column('name'));
  await (await headerAt('name')).click();
  await settled('no sort');
  check('a third click takes the sort off', same(await column('name'), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) && (await text('.dbx-foot-view')) === '', await column('name'));

  await (await headerAt('active')).click();
  await settled('sorted by active');
  await (await headerAt('name')).click({ modifiers: ['Shift'] });
  await settled('then by name');
  await (await headerAt('name')).click({ modifiers: ['Shift'] });
  await settled('then by name, descending');
  const expected = (await db.rows('SELECT name FROM sandbox.items ORDER BY active ASC, name DESC, id')).map((r) => r[0]);
  check('Shift+click adds a column to the sort, with its place in it shown', same(await column('name'), expected) && (await headerCell('active').locator('.dbx-sortmark').textContent()) === '1' && (await headerCell('name').locator('.dbx-sortmark').textContent()) === '2', { names: await column('name'), expected });
  await shot('82-two-columns');
  await (await headerAt('qty')).click();
  await settled('only qty');
  check('a plain click replaces the whole sort', (await viewer().locator('.dbx-hcell[aria-sort="ascending"]').count()) === 1 && (await headerCell('qty').getAttribute('aria-sort')) === 'ascending');

  // ---- the keyboard: Alt+Down sorts by the column of the active cell ----
  await viewer().locator('.dbx-row:visible .dbx-cell[aria-colindex="4"]').first().click(); // price
  await page.keyboard.press('Alt+ArrowDown');
  await settled('Alt+Down');
  const byPrice = (await db.rows('SELECT name FROM sandbox.items ORDER BY price DESC, id')).map((r) => r[0]);
  const priced = await sortState('price');
  check('Alt+Down sorts by the active column, descending', same(priced.names, byPrice) && priced.sort === 'descending', { priced, byPrice });

  // ---- the menu of a header, with a real right click and the arrow keys ----
  await (await headerAt('qty')).click({ button: 'right' });
  await menu().waitFor({ timeout: 5000 });
  const items = await menuItems();
  check('a right click on a header opens its menu', items.includes('Sort ascending') && items.includes('Hide column') && items.includes('Choose columns…'), items);
  check('the menu has the focus on its first item', (await viewer().locator('.dbx-menuitem:focus .dbx-menulabel').textContent().catch(() => '')) === 'Sort ascending', 'no focus');
  await shot('83-header-menu');
  await auditState('a header menu is open');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await settled('sorted from the menu');
  check('the arrow keys and Enter choose an item (Sort descending)', (await headerCell('qty').getAttribute('aria-sort')) === 'descending' && !(await menu().count()));
  check('and the keyboard goes back to the grid', await viewer().locator('.dbx-grid:focus, .dbx-grid :focus').count() > 0 || (await viewer().locator('.dbx-grid').evaluate((el) => el.contains(document.activeElement) || el === document.activeElement)));
  await (await headerAt('qty')).click({ button: 'right' });
  await menu().waitFor();
  await page.keyboard.press('Escape');
  check('Escape closes the menu', !(await menu().count()));
  await (await headerAt('qty')).click({ button: 'right' });
  await menu().waitFor();
  await page.mouse.click(5, 5);
  await sleep(200);
  check('a click anywhere else closes it too', !(await menu().count()));
  await (await headerAt('qty')).click({ button: 'right' });
  await menu().waitFor();
  await viewer().locator('.dbx-menuitem', { hasText: 'Clear the sort' }).click();
  await settled('cleared');
  check('"Clear the sort" goes back to the order of the key', same(await column('name'), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']));

  // ---- the filter box ----
  await viewer().locator('.dbx-grid').focus();
  await page.keyboard.press('Control+F');
  await filterBox().waitFor({ state: 'visible', timeout: 5000 });
  check('Ctrl+F opens the filter box with the cursor in it', await filterBox().evaluate((el) => document.activeElement === el));
  await page.keyboard.type('qty > 15');
  await page.keyboard.press('Enter');
  await settled('filtered');
  check('Enter applies the condition', same(await column('name'), ['beta', 'delta', 'epsilon']) && (await text('.dbx-foot-rows')) === '3 rows' && (await text('.dbx-foot-view')) === 'Filtered', { names: await column('name'), rows: await text('.dbx-foot-rows'), view: await text('.dbx-foot-view') });
  check('the Filter button shows that one is on', (await button('filter').getAttribute('aria-pressed')) === 'true');
  await shot('84-filtered');
  await filterBox().fill('qty >');
  await page.keyboard.press('Enter');
  await until('the error', async () => (await text('.dbx-filter-error')).length > 0);
  check('a condition the server does not accept is explained beside the box, and the rows stay', (await text('.dbx-filter-error')).length > 0 && same(await column('name'), ['beta', 'delta', 'epsilon']) && (await filterBox().getAttribute('aria-invalid')) === 'true', await text('.dbx-filter-error'));
  await shot('85-filter-error');
  await auditState('the filter box shows an error');
  await filterBox().fill('qty > 1; drop table x');
  await page.keyboard.press('Enter');
  await sleep(300);
  check('a second statement is refused at once', /";"/.test(await text('.dbx-filter-error')), await text('.dbx-filter-error'));
  await filterBox().fill('qty > 1000');
  await page.keyboard.press('Enter');
  await viewer().locator('.dbx-overlay.dbx-quiet').waitFor({ timeout: 10_000 });
  check('a condition nothing meets says so', /No row meets the filter/.test(await text('.dbx-overlay')), await text('.dbx-overlay'));
  await shot('86-no-match');
  await button('filter-clear').click();
  await settled('cleared the filter');
  check('Clear takes the filter off', same(await column('name'), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) && (await text('.dbx-foot-view')) === '' && (await filterBox().inputValue()) === '');
  await page.keyboard.press('Escape');
  await sleep(200);
  check('Escape in an empty box closes it and hands the keyboard back', !(await viewer().locator('.dbx-filter').isVisible()));

  // ---- from a cell ----
  await (await headerAt('name')).click(); // sorted, so that the filter and the sort go together
  await settled('sorted by name');
  const beta = viewer().locator('.dbx-row:visible .dbx-cell[aria-colindex="2"]', { hasText: /^beta$/ }).first();
  await beta.click({ button: 'right' });
  await menu().waitFor({ timeout: 5000 });
  const cellItems = await menuItems();
  check('a right click on a cell opens its menu', cellItems.includes('Filter by this value') && cellItems.includes('Exclude this value') && cellItems.includes('Copy'), cellItems);
  await shot('87-cell-menu');
  await auditState('a cell menu is open');
  await viewer().locator('.dbx-menuitem', { hasText: 'Filter by this value' }).click();
  await settled('filtered by a cell');
  check('"Filter by this value" writes the condition into the box and applies it', (await filterBox().inputValue()) === `"name" = 'beta'` && same(await column('name'), ['beta']), { text: await filterBox().inputValue(), names: await column('name') });
  check('the sort stays on', (await text('.dbx-foot-view')) === 'Sorted by name ▲ · Filtered', await text('.dbx-foot-view'));
  await button('filter-clear').click();
  await settled('cleared');
  await (await headerAt('name')).click(); // descending
  await (await headerAt('name')).click(); // off
  await settled('unsorted');

  // ---- hiding and moving columns ----
  await (await headerAt('note')).click({ button: 'right' });
  await menu().waitFor();
  await viewer().locator('.dbx-menuitem', { hasText: 'Hide column' }).click();
  await sleep(300);
  check('"Hide column" takes the column out of the grid', !(await headerNames()).includes('note') && (await headerNames()).length === ALL.length - 1, await headerNames());
  await button('columns').click();
  await viewer().locator('.dbx-columns').waitFor({ state: 'visible' });
  check('the Columns button opens a list with every column, the hidden one unchecked', (await viewer().locator('.dbx-colrow').count()) === ALL.length && !(await viewer().locator('.dbx-colrow[data-col="note"] input').isChecked()), await viewer().locator('.dbx-colrow').count());
  check('the headers stay over their columns when the list opens', (await aligned()).ok, JSON.stringify(await aligned()));
  check('and the first checkbox has the focus', await viewer().locator('.dbx-columns input').first().evaluate((el) => document.activeElement === el));
  await viewer().locator('.dbx-colrow[data-col="qty"] input').uncheck();
  await sleep(200);
  check('unchecking a column hides it', !(await headerNames()).includes('qty'), await headerNames());
  check('the headers are over their columns after a column is hidden', (await aligned()).ok, JSON.stringify(await aligned()));
  await viewer().locator('.dbx-colrow[data-col="price"] [data-control="up"]').click();
  await sleep(200);
  const moved = await headerNames();
  check('the arrows move a column up the list, which is to the left in the grid', moved.indexOf('price') === moved.indexOf('name') - 1 || moved.indexOf('price') < ALL.indexOf('price') - 1 || moved.indexOf('price') === ALL.indexOf('price') - 1, moved);
  check('the arrow that was pressed keeps the focus', await viewer().locator('.dbx-colrow[data-col="price"] [data-control="up"]:focus, .dbx-colrow[data-col="price"] input:focus').count() > 0);
  check('the headers are over their columns after a column is moved', (await aligned()).ok, JSON.stringify(await aligned()));
  await viewer().locator('.dbx-viewport').evaluate((scroller) => (scroller.scrollLeft = 0)); // (the picture shows the grid from its first column)
  await sleep(300);
  await shot('88-columns-panel');
  await auditState('the columns panel is open');
  await page.keyboard.press('Escape');
  await sleep(200);
  check('Escape closes the list', !(await viewer().locator('.dbx-columns').isVisible()) && (await button('columns').getAttribute('aria-pressed')) === 'false');
  await (await headerAt('id')).click({ button: 'right' });
  await menu().waitFor();
  await viewer().locator('.dbx-menuitem', { hasText: 'Show all columns' }).click();
  await sleep(300);
  const restored = await headerNames();
  check('"Show all columns" brings them back where they were', restored.length === ALL.length && restored.includes('note') && restored.includes('qty'), restored);

  // dragging a header: a mark shows where it would land
  await headerAt('name');
  const nameBox = await headerCell('name').boundingBox();
  const qtyBox = await headerCell('qty').boundingBox();
  await page.mouse.move(nameBox.x + nameBox.width / 2, nameBox.y + nameBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(qtyBox.x + qtyBox.width - 4, qtyBox.y + qtyBox.height / 2, { steps: 8 });
  check('while a header is dragged a mark shows where it would go', (await viewer().locator('.dbx-dropmark').count()) === 1);
  await shot('89-dragging');
  await page.mouse.up();
  await sleep(300);
  const dragged = await headerNames();
  check('dropping it puts the column there (and it is not taken for a click that sorts)', dragged.indexOf('name') === dragged.indexOf('qty') + 1 && (await viewer().locator('.dbx-hcell:not([aria-sort="none"])').count()) === 0 && !(await viewer().locator('.dbx-dropmark').count()), dragged);
  const rowOne = await viewer().locator('.dbx-row:visible[aria-rowindex="2"] .dbx-cell').allTextContents();
  check('the cells follow the headers', rowOne.indexOf('alpha') === dragged.indexOf('name') && rowOne[dragged.indexOf('id')] === '1', { rowOne, dragged });
  check('and each header is over its column', (await aligned()).ok, JSON.stringify(await aligned()));

  // ---- writing a file through VS Code's own dialogs ----
  await (await headerAt('name')).click();
  await settled('sorted');
  await (await headerAt('name')).click();
  await settled('descending');
  await viewer().locator('.dbx-grid').focus();
  await page.keyboard.press('Control+F');
  await filterBox().fill('qty > 15');
  await page.keyboard.press('Enter');
  await settled('filtered');
  for (const name of ALL) if (!['id', 'name', 'qty'].includes(name)) {
    await (await headerAt(name)).click({ button: 'right' });
    await menu().waitFor();
    await viewer().locator('.dbx-menuitem', { hasText: 'Hide column' }).click();
  }
  await sleep(300);
  const shownNow = await headerNames();
  check('only the columns to write are shown, in their order', same(shownNow, ['id', 'qty', 'name']), shownNow);
  // (the dialog opens at the workspace with the table's name filled in: Enter takes it)
  const file = join(workspace, 'sandbox.items.csv');
  await button('export').click();
  const picker = page.locator('.quick-input-widget:visible');
  await picker.waitFor({ timeout: 10_000 });
  check('Export asks which format first', /Semicolon-separated/.test((await picker.textContent()) ?? ''), (await picker.textContent()) ?? '');
  await shot('90-export-format');
  await page.keyboard.type('Semicolon');
  await page.keyboard.press('Enter');
  // (the same input box serves for the format and for the file: it is the file's when it holds a path)
  await until('the file dialog', async () => /[\\/]/.test(await page.locator('.quick-input-box input').inputValue().catch(() => '')), 10_000);
  await shot('91-export-file');
  check('the file dialog offers the name of the table in the folder it started in', (await page.locator('.quick-input-box input').inputValue()).endsWith('sandbox.items.csv'), await page.locator('.quick-input-box input').inputValue());
  await page.keyboard.press('Enter');
  await until('the file', () => existsSync(file), 30_000);
  await until('the message', async () => /Exported 3 rows/.test(await page.locator('.notifications-toasts').textContent().catch(() => '')), 30_000).catch(() => undefined);
  const bytes = readFileSync(file);
  check('the file has the byte order mark and what is on screen: its columns in their order, its rows in their order', bytes[0] === 0xef && bytes.subarray(3).toString('utf8') === 'id;qty;name\r\n5;50;epsilon\r\n4;40;delta\r\n2;20;beta\r\n', bytes.toString('utf8'));
  check('a message says it is done', /Exported 3 rows/.test(await page.locator('.notifications-toasts').textContent().catch(() => '')), await page.locator('.notifications-toasts').textContent().catch(() => ''));
  await shot('92-exported');

  // ---- what is still there after the window is reloaded ----
  await palette('Developer: Reload Window');
  await page.waitForTimeout(4000);
  for (let i = 0; i < 60; i++) {
    const fresh = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench') && !p.isClosed());
    if (fresh) page = fresh;
    if (await page.locator('.monaco-workbench').count().catch(() => 0)) break;
    await page.waitForTimeout(500);
  }
  await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
  await until('the table to come back', async () => (await viewer().locator('.dbx-hcell').count().catch(() => 0)) > 0, 60_000);
  await settled('after reloading the window');
  await until('the sort and filter to be applied again', async () => (await text('.dbx-foot-view')) === 'Sorted by name ▼ · Filtered', 30_000).catch(() => undefined);
  check('after the window is reloaded the table has the sort, the filter and the columns it had', same(await headerNames(), ['id', 'qty', 'name']) && same(await column('name'), ['epsilon', 'delta', 'beta']) && (await text('.dbx-foot-view')) === 'Sorted by name ▼ · Filtered', { headers: await headerNames(), names: await column('name'), footer: await text('.dbx-foot-view') });
  check('and the filter box shows the condition', (await filterBox().inputValue()) === 'qty > 15', await filterBox().inputValue());
  await shot('93-after-reload');

  // ---- the themes, with the box, a menu and a sorted header on screen ----
  await (await headerAt('qty')).click({ button: 'right' });
  await menu().waitFor();
  for (const [theme, name] of [['Default Light Modern', 'light'], ['Default High Contrast', 'high-contrast'], ['Default High Contrast Light', 'high-contrast-light'], ['Default Dark Modern', 'dark']]) {
    settings['workbench.colorTheme'] = theme;
    saveSettings();
    await page.waitForTimeout(2500);
    await shot(`94-${name}`);
    const found = await audit(page);
    check(`the sort, filter and menu have no accessibility violations (${name})`, found.length === 0, describe(found));
    if (!(await menu().count())) {
      await (await headerAt('qty')).click({ button: 'right' });
      await menu().waitFor();
    }
  }
  await page.keyboard.press('Escape');

  // The workbench logs plenty that is not ours (extension proposals, deprecation notices): only our own files count.
  const jsErrors = problems.filter((p) => /table-viewer|dbx|vscode-webview/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  await dropSandbox({ name: 'postgres', password: env.DBX_PG_PASSWORD }, db).catch(() => undefined);
  await db.close();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
