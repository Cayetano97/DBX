// Drives the real VS Code UI (Playwright over CDP) through editing a table with real mouse and keyboard input: typing over a
// cell, F2/Enter/Tab/Escape, Delete, the toolbar, adding and deleting rows, Ctrl+S / Ctrl+Z / Ctrl+C / Ctrl+V, the confirmation
// before a key changes, a conflicting save, and the states in the three kinds of theme; takes screenshots.
// Usage: node bench/ui-edit.mjs [out=<dir>]   (needs the dbx-spike postgres container and a built extension; it rebuilds its
// own `sandbox` schema)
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
const shots = args.out ?? join(root, 'bench', 'results', 'ui-edit');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const db = await rawPg({ engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' });
const reset = () => resetSandbox({ name: 'postgres', password: env.DBX_PG_PASSWORD }, db);
await reset();

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-edit-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'files.autoSave': 'off',
  'dbx.connections': [{ id: 'ui-pg', name: 'UI Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

const port = 9335;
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
const metrics = {};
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
const sleep = (ms) => page.waitForTimeout(ms);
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
/** Cell of data row r (0-based), column c (0-based); pool rows that are scrolled out of use are hidden. */
const cell = (r, c) => viewer().locator(`.dbx-row[aria-rowindex="${r + 2}"]:visible .dbx-cell[aria-colindex="${c + 1}"]`);
const rowEl = (r) => viewer().locator(`.dbx-row[aria-rowindex="${r + 2}"]:visible`);
const gutterOf = (n) => viewer().locator('.dbx-grow:visible').filter({ hasText: new RegExp(`^${n}$`) }).first();
const cellText = async (r, c) => ((await cell(r, c).textContent({ timeout: 5000 }).catch(() => null)) ?? '').trim();
const editor = () => viewer().locator('.dbx-editor');
const button = (action) => viewer().locator(`[data-action="${action}"]`);
const saveLabel = () => text('[data-action="save"] .dbx-tool-label');
const pendingText = () => text('.dbx-foot-pending');
// (The SQL preview is an untitled document, which is always dirty: only the tab of the table counts.)
const tabDirty = async () => (await page.locator('.tabs-container .tab.dirty', { hasText: /items|codes|composite_pk/ }).count()) > 0;
const COL = { id: 0, name: 1, qty: 2, price: 3, active: 4, born: 5, seen: 6, uid: 7, doc: 8, blob: 9, tags: 10, note: 11, ch: 12 };

/** Rows on screen, and (when `table` is given) the page of that table: a tab that is being replaced still shows the old one. */
const settled = async (what, table) => {
  for (let i = 0; i < 300; i++) {
    try {
      const title = table ? await text('.dbx-title b') : '';
      if (!table || title.endsWith(`.${table}`)) {
        const loading = await viewer().locator('.dbx-loading:visible').count();
        const cells = await viewer().locator('.dbx-cell:not(.dbx-loading):visible').count();
        if (cells > 0 && loading === 0) return;
      }
    } catch {
      // the webview is being replaced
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
const holds = async (fn, timeoutMs = 5000) => {
  try {
    await until('condition', fn, timeoutMs);
    return true;
  } catch {
    return false;
  }
};
/** Shows a table in the tree from a collapsed state, whatever was expanded before. */
const showTable = async (schema, table) => {
  // The title actions are hover-only in current VS Code (not visible to a scripted click): take the DOM click.
  await page.locator('.sidebar a.action-label[aria-label="Collapse All"]').first().evaluate((el) => el.click());
  await expand('UI Postgres', schema);
  await expand(schema, 'Tables');
  await expand('Tables', table);
};
const openFromTree = async (name) => {
  await treeRow(name).click();
  await settled(name, name);
};
const click = async (r, c) => {
  await cell(r, c).click();
};
const dbRows = (sql) => db.rows(sql);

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
  await openFromTree('items');
  await shot('70-initial');

  check('the toolbar offers the editing buttons', (await button('add-row').isVisible()) && (await button('delete-row').isVisible()) && (await button('save').isVisible()) && (await button('preview').isVisible()), 'missing buttons');
  check('Save and Discard are off while nothing is pending', (await button('save').isDisabled()) && (await button('discard').isDisabled()));
  check('there is no read-only banner on an editable table', !(await viewer().locator('.dbx-banner').isVisible()));

  // ---- typing over a cell: the first key opens the editor and keeps the key, the rest goes in ----
  await click(0, COL.qty);
  const typedAt = Date.now();
  await page.keyboard.type('77');
  await editor().waitFor({ state: 'visible' });
  metrics['typing: first key to editor on screen (ms, includes the automation round trip)'] = Date.now() - typedAt;
  check('typing over a cell opens the editor with exactly what was typed', (await editor().inputValue()) === '77', await editor().inputValue());
  const box = await editor().boundingBox();
  const target = await cell(0, COL.qty).boundingBox();
  check('the editor sits on the cell', Math.abs(box.x - target.x) <= 2 && Math.abs(box.y - target.y) <= 2, JSON.stringify({ box, target }));
  await shot('71-editing');
  const enterAt = Date.now();
  await page.keyboard.press('Enter');
  await viewer().locator('.dbx-row[aria-rowindex="2"] .dbx-cell.dbx-edited').first().waitFor({ timeout: 5000 });
  metrics['Enter to the pending value drawn (ms, includes the automation round trip)'] = Date.now() - enterAt;
  check('Enter commits: the cell shows the new value, marked', (await cellText(0, COL.qty)) === '77' && (await cell(0, COL.qty).evaluate((el) => el.classList.contains('dbx-edited'))), await cellText(0, COL.qty));
  await sleep(400);
  check('and the editor does not come back', (await editor().count()) === 0, 'the editor reopened after Enter');
  check('the footer and Save count the change', (await pendingText()).startsWith('1 pending') && (await saveLabel()) === 'Save (1)', JSON.stringify([await pendingText(), await saveLabel()]));
  check('the tab is dirty', await holds(tabDirty), 'tab is clean');
  check('the database has not been touched', JSON.stringify(await dbRows('SELECT qty FROM sandbox.items WHERE id = 1')) === '[["10"]]');
  await shot('72-edited');

  // ---- Enter edits in place; Escape gives up; Tab accepts and moves on ----
  await click(1, COL.name);
  await page.keyboard.press('Enter');
  await editor().waitFor({ state: 'visible' });
  check('Enter opens the editor on the current text', (await editor().inputValue()) === 'beta', await editor().inputValue());
  await page.keyboard.press('End');
  await page.keyboard.type('-x');
  await page.keyboard.press('Enter');
  check('editing in place appends to the text', await holds(async () => (await cellText(1, COL.name)) === 'beta-x'), await cellText(1, COL.name));

  await click(2, COL.name);
  await page.keyboard.press('F2');
  await editor().waitFor({ state: 'visible' });
  await page.keyboard.type('zzz');
  await page.keyboard.press('Escape');
  await sleep(300);
  check('Escape closes the editor and keeps the old value', (await editor().count()) === 0 && (await cellText(2, COL.name)) === 'gamma', await cellText(2, COL.name));

  await click(3, COL.name);
  await page.keyboard.press('F2');
  await editor().waitFor({ state: 'visible' });
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.keyboard.press('Tab');
  check('Tab accepts the edit', await holds(async () => (await cellText(3, COL.name)) === 'delta!'), await cellText(3, COL.name));
  check('and moves to the next cell without opening it', (await editor().count()) === 0 && (await viewer().locator('[role="grid"]').getAttribute('aria-activedescendant')) !== null);
  await page.keyboard.type('4');
  await editor().waitFor({ state: 'visible' });
  check('typing then edits the next cell', (await editor().inputValue()) === '4', await editor().inputValue());
  await page.keyboard.press('Escape');

  // ---- Delete clears a cell; the toolbar sets NULL and DEFAULT ----
  await click(3, COL.qty);
  await page.keyboard.press('Delete');
  check('Delete sets the cell to NULL', await holds(async () => (await cellText(3, COL.qty)) === 'NULL'), await cellText(3, COL.qty));
  await click(0, COL.price);
  await button('set-null').click();
  check('the NULL button does the same', await holds(async () => (await cellText(0, COL.price)) === 'NULL'), await cellText(0, COL.price));
  await click(4, COL.name);
  await button('set-default').click();
  check('the DEFAULT button asks the database for the default', await holds(async () => (await cellText(4, COL.name)) === 'DEFAULT'), await cellText(4, COL.name));
  check('and the cell is drawn as a default', await cell(4, COL.name).evaluate((el) => el.classList.contains('dbx-default')));
  await click(0, COL.qty);
  await shot('73-pending-cells');

  // ---- a bad value is refused where it is typed ----
  await click(1, COL.qty);
  await page.keyboard.type('abc');
  await page.keyboard.press('Enter');
  await sleep(300);
  check('a value the column cannot hold keeps the editor open, flagged', (await editor().count()) === 1 && (await editor().getAttribute('aria-invalid')) === 'true', 'the editor closed or was not flagged');
  check('and says why in the status line', /whole number/.test(await text('.dbx-message')), await text('.dbx-message'));
  await page.keyboard.press('Escape');

  // ---- rows: delete from the gutter, add at the end ----
  await gutterOf(5).click();
  await button('delete-row').click();
  check('Delete marks the selected row, struck through', await holds(() => rowEl(4).evaluate((el) => el.classList.contains('dbx-deleted'))), 'row 5 is not marked');
  await button('add-row').click();
  await editor().waitFor({ state: 'visible', timeout: 10_000 });
  check('Add row opens an editor on the new row', await holds(async () => (await viewer().locator('.dbx-grow.dbx-inserted').count()) === 1), 'no new row');
  await page.keyboard.type('eta');
  await page.keyboard.press('Tab');
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  check('typing and Tab fill in the new row', await holds(async () => (await cellText(5, COL.name)) === 'eta' && (await cellText(5, COL.qty)) === '5'), JSON.stringify([await cellText(5, COL.name), await cellText(5, COL.qty)]));
  check('the new row shows DEFAULT for what the database fills in', (await cellText(5, COL.active)) === 'DEFAULT', await cellText(5, COL.active));
  await shot('74-rows');

  // ---- what saving would run ----
  await button('preview').click();
  const sqlTab = await holds(async () => (await page.locator('.tabs-container .tab .label-name', { hasText: /DBX preview/ }).count()) > 0, 10_000);
  check('Preview SQL opens the statements in an editor beside', sqlTab, 'no SQL editor');
  const sqlText = await page.locator('.editor-instance .view-lines').last().textContent().catch(() => '');
  check('with the transaction, the updates, the delete and the insert', /BEGIN/.test(sqlText) && /UPDATE/.test(sqlText) && /DELETE/.test(sqlText) && /INSERT/.test(sqlText) && /COMMIT/.test(sqlText), sqlText.slice(0, 300));
  await shot('75-preview');
  const previewTab = page.locator('.tabs-container .tab', { hasText: /DBX preview/ });
  await previewTab.first().click();
  await palette('View: Revert and Close Editor'); // an untitled document would ask what to do with it
  await previewTab.first().waitFor({ state: 'detached', timeout: 10_000 });
  await page.locator('.tabs-container .tab', { hasText: /^items/ }).first().click();
  await settled('after coming back to the table');
  check('coming back, the pending changes are still there', (await pendingText()).includes('pending') && (await cellText(0, COL.qty)) === '77', await pendingText());

  // ---- save with Ctrl+S ----
  await click(0, COL.qty);
  const saveAt = Date.now();
  await page.keyboard.press('Control+S');
  await until('the save to finish', async () => (await pendingText()) === '' && !(await tabDirty()), 20_000);
  metrics['Ctrl+S to nothing pending and the tab clean (ms, 5 rows)'] = Date.now() - saveAt;
  const stored = await dbRows('SELECT id, name, qty, CAST(price AS varchar(10)) FROM sandbox.items ORDER BY id');
  const names = stored.map((r) => r[1]);
  check('Ctrl+S wrote the changes: edits, the NULLs, the new row and the delete', names.join() === 'alpha,beta-x,gamma,delta!,eta', JSON.stringify(stored));
  check('the cell values arrived as typed', stored[0][2] === '77' && stored[0][3] === null && stored[3][2] === null && stored[4][2] === '5', JSON.stringify(stored));
  await settled('after saving');
  check('the page was read again and shows the new row', (await cellText(4, COL.name)) === 'eta' && (await viewer().locator('.dbx-edited').count()) === 0, await cellText(4, COL.name));
  await shot('76-saved');

  // ---- Ctrl+Z, Ctrl+Y, Ctrl+C, Ctrl+V: VS Code's own shortcuts reach the table ----
  await click(1, COL.qty);
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  check('another edit is pending', await holds(async () => (await cellText(1, COL.qty)) === '99'));
  await page.keyboard.press('Control+Z');
  check('Ctrl+Z undoes it', await holds(async () => (await cellText(1, COL.qty)) === '20' && (await pendingText()) === ''), `${await cellText(1, COL.qty)} / ${await pendingText()}`);
  await page.keyboard.press('Control+Y');
  check('Ctrl+Y redoes it', await holds(async () => (await cellText(1, COL.qty)) === '99'), await cellText(1, COL.qty));
  await click(1, COL.name);
  await page.keyboard.press('Control+C');
  await sleep(600);
  await click(2, COL.name);
  await page.keyboard.press('Control+V');
  check('Ctrl+C then Ctrl+V on another cell pastes the text', await holds(async () => (await cellText(2, COL.name)) === 'beta-x'), await cellText(2, COL.name));

  // ---- someone else changed the row: the save says so, on the row ----
  await db.run('UPDATE sandbox.items SET qty = 21 WHERE id = 2');
  await click(1, COL.qty);
  await page.keyboard.press('Control+S');
  check('a conflicting save marks the row with the problem', await holds(() => rowEl(1).evaluate((el) => el.classList.contains('dbx-problem')), 10_000), 'row is not marked');
  check('and nothing of the save was applied', JSON.stringify(await dbRows('SELECT qty, name FROM sandbox.items WHERE id IN (2, 3) ORDER BY id')) === '[["21","beta-x"],[null,"gamma"]]', JSON.stringify(await dbRows('SELECT qty, name FROM sandbox.items WHERE id IN (2, 3) ORDER BY id')));
  check('the tab stays dirty', await tabDirty());
  await shot('77-problem');
  await button('discard').click();
  check('Discard throws every pending change away', await holds(async () => (await pendingText()) === '' && !(await tabDirty())), `${await pendingText()}`);

  // ---- changing a key asks first ----
  await reset();
  await showTable('sandbox', 'codes');
  await openFromTree('codes');
  await click(0, 0);
  await page.keyboard.type('A9');
  await page.keyboard.press('Enter');
  await page.locator('.monaco-dialog-box').waitFor({ state: 'visible', timeout: 10_000 });
  check('changing a key column asks, naming the column', /"code"/.test((await page.locator('.monaco-dialog-box .dialog-message-text').textContent()) ?? ''), await page.locator('.monaco-dialog-box').textContent());
  await shot('78-key-dialog');
  await page.locator('.monaco-dialog-box .dialog-buttons .monaco-button', { hasText: /^Cancel$/ }).first().click();
  await sleep(500);
  check('Cancel records nothing', (await pendingText()) === '' && (await cellText(0, 0)) === 'A1', `${await pendingText()} / ${await cellText(0, 0)}`);
  await click(0, 0);
  await page.keyboard.type('A9');
  await page.keyboard.press('Enter');
  await page.locator('.monaco-dialog-box').waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('.monaco-dialog-box .dialog-buttons .monaco-button', { hasText: /^Change$/ }).first().click();
  check('Change records it', await holds(async () => (await cellText(0, 0)) === 'A9' && (await pendingText()).startsWith('1 pending')), `${await cellText(0, 0)} / ${await pendingText()}`);
  await page.keyboard.press('Control+S');
  await until('the key change to be saved', async () => (await pendingText()) === '' && !(await tabDirty()), 20_000);
  check('and Save writes it', JSON.stringify(await dbRows('SELECT code FROM sandbox.codes ORDER BY code')) === '[["A9"],["B2"]]', JSON.stringify(await dbRows('SELECT code FROM sandbox.codes ORDER BY code')));

  // ---- the editor follows its cell when the grid scrolls ----
  await reset();
  await showTable('edge', 'composite_pk');
  await openFromTree('composite_pk');
  await click(4, 3);
  await page.keyboard.press('F2');
  await editor().waitFor({ state: 'visible' });
  const vbox = await viewer().locator('.dbx-viewport').boundingBox();
  await page.mouse.move(vbox.x + vbox.width / 2, vbox.y + vbox.height / 2);
  await page.mouse.wheel(0, 40); // about two rows
  await sleep(500);
  const moved = await editor().boundingBox();
  const same = await cell(4, 3).boundingBox();
  check('scrolling moves the open editor with its cell', moved !== null && same !== null && Math.abs(moved.y - same.y) <= 2 && Math.abs(moved.x - same.x) <= 2, JSON.stringify({ moved, same }));
  await page.mouse.wheel(0, 2000);
  await sleep(500);
  const parked = await editor().boundingBox();
  const outer = await viewer().locator('.dbx-viewport').boundingBox();
  check('and while its cell is out of view the editor stays open, parked off screen', (await editor().count()) === 1 && parked !== null && (parked.x + parked.width <= outer.x || parked.y + parked.height <= outer.y), JSON.stringify({ parked, outer }));
  check('and keeps the keyboard', await editor().evaluate((el) => document.activeElement === el), 'the editor lost focus');
  await page.keyboard.press('Escape');

  // ---- all the states, in every kind of theme ----
  await reset();
  await showTable('sandbox', 'items');
  await openFromTree('items');
  await click(0, COL.qty);
  await page.keyboard.type('77');
  await page.keyboard.press('Enter');
  await click(1, COL.name);
  await button('set-default').click();
  await gutterOf(4).click();
  await button('delete-row').click();
  await button('add-row').click();
  await editor().waitFor({ state: 'visible' });
  await page.keyboard.type('new');
  await page.keyboard.press('Enter');
  await db.run('UPDATE sandbox.items SET qty = 11 WHERE id = 1'); // makes row 1's save a conflict
  await click(0, COL.name);
  await page.keyboard.press('Control+S');
  await holds(() => rowEl(0).evaluate((el) => el.classList.contains('dbx-problem')), 10_000);
  await click(2, COL.name);
  await page.keyboard.press('F2');
  await editor().waitFor({ state: 'visible' });
  for (const [theme, name] of [['Default Dark Modern', '80-dark'], ['Default Light Modern', '81-light'], ['Default High Contrast', '82-high-contrast'], ['Default High Contrast Light', '83-high-contrast-light']]) {
    settings['workbench.colorTheme'] = theme;
    saveSettings();
    await page.waitForTimeout(2500);
    await shot(name);
    const found = await audit(page);
    check(`the table editor has no accessibility violations (${name})`, found.length === 0, describe(found));
  }
  const states = await viewer().locator('body').evaluate(() => ({
    edited: document.querySelectorAll('.dbx-cell.dbx-edited').length,
    deleted: document.querySelectorAll('.dbx-row.dbx-deleted').length,
    inserted: document.querySelectorAll('.dbx-row.dbx-inserted').length,
    problem: document.querySelectorAll('.dbx-row.dbx-problem').length,
  }));
  check('every state is drawn at once: edited, deleted, inserted and problem rows', states.edited > 0 && states.deleted > 0 && states.inserted > 0 && states.problem > 0, JSON.stringify(states));

  // The workbench logs plenty that is not ours (extension proposals, deprecation notices): only our own files count.
  const jsErrors = problems.filter((p) => /table-viewer|dbx|vscode-webview/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await dropSandbox({ name: 'postgres', password: env.DBX_PG_PASSWORD }, db).catch(() => {});
  await db.close();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log(JSON.stringify(metrics, null, 2));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
