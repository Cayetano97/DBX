// Drives the real VS Code UI (Playwright over CDP) through what the "improvements" added: the MCP server starting with the window,
// groups of connections (move, rename, remove, F2, duplicate, edit one part), a way out of a failed connection, the environment banner,
// the table viewer (foreign keys, frozen columns, the view that is remembered after the tab is closed) and the results panel (filter and
// sort inside a result, the query timeout).
// Usage: node bench/ui-improvements.mjs [out=<dir>]   (needs the dbx-spike postgres container and a built extension; it rebuilds its own
// `sandbox` schema)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { rawPg } from '../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../test/db/sandbox.ts';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-improvements');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const db = await rawPg({ engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' });
await resetSandbox({ name: 'postgres', password: env.DBX_PG_PASSWORD }, db);
// A second kid, so following a foreign key after going back updates the already open (hidden) items tab to another row.
await db.run('INSERT INTO sandbox.kids VALUES (2, 2)');

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-imp-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const MCP_PORT = 47991;
const server = { engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' };
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  // a click selects a row (and does not open it): F2 and the menus act on the selection
  'workbench.tree.expandMode': 'doubleClick',
  // the server is on, and on a port of its own, so a DBX that is installed on this machine is not in the way
  'dbx.mcp.enabled': true,
  'dbx.mcp.port': MCP_PORT,
  'dbx.connections': [
    { id: 'ui-pg', name: 'UI Postgres', ...server, group: 'Lab/Local' },
    { id: 'ui-prod', name: 'UI Production', ...server, environment: 'production', color: 'red', confirmWrites: true, group: 'Lab' },
    { id: 'ui-plain', name: 'Plain Postgres', ...server },
    { id: 'ui-bad', name: 'Bad Password', ...server },
  ],
};
writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
const saved = () => JSON.parse(readFileSync(settingsFile, 'utf8'));
const entry = (id) => saved()['dbx.connections'].find((c) => c.id === id);

const port = 9342;
const child = spawn(
  executablePath,
  [workspace, `--extensionDevelopmentPath=${root}`, `--user-data-dir=${join(scratch, 'user')}`, `--extensions-dir=${join(scratch, 'ext')}`, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--password-store=basic', `--remote-debugging-port=${port}`],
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
const sleep = (ms) => page.waitForTimeout(ms);
const shot = async (name) => {
  await sleep(400);
  await page.screenshot({ path: join(shots, `${name}.png`), timeout: 15_000 }).then(
    () => console.log(`screenshot ${name}`),
    (err) => console.log(`screenshot ${name} not taken: ${String(err.message).split('\n')[0]}`),
  );
};
const until = async (what, fn, timeoutMs = 15_000) => {
  const started = Date.now();
  for (;;) {
    const value = await fn().catch(() => false);
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await page.waitForTimeout(60);
  }
};
const holds = async (fn, timeoutMs = 5000) => until('condition', fn, timeoutMs).then(() => true, () => false);
const palette = async (command) => {
  await page.keyboard.press('F1');
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  await page.locator('.quick-input-widget input').first().click();
  await page.keyboard.type(command);
  await sleep(500);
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
const rowNamed = (name) => page.locator('.sidebar .monaco-list-row').filter({ has: page.locator('.label-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) }).first();
const levelOf = async (name) => Number((await rowNamed(name).getAttribute('aria-level')) ?? 0);
const expand = async (text, next) => {
  await treeRow(text).click();
  await page.keyboard.press('ArrowRight');
  await treeRow(next).waitFor({ timeout: 30_000 });
};
const contextAction = async (row, label) => {
  // (a tooltip from the last hover would be over the row)
  await page.mouse.move(900, 700);
  await sleep(500);
  const menu = page.locator('.monaco-menu >> visible=true');
  for (let attempt = 1; ; attempt++) {
    await row.click({ button: 'right' });
    if (await menu.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) break;
    if (attempt === 4) throw new Error('the context menu did not open');
    await page.keyboard.press('Escape');
  }
  const item = menu.locator('.action-item', { hasText: label }).first();
  await item.hover();
  await until(`the "${label}" entry to be the menu's choice`, async () => ((await item.getAttribute('class')) ?? '').includes('focused'), 3000);
  await page.keyboard.press('Enter');
};
const menuLabels = async (row) => {
  const menu = page.locator('.monaco-menu >> visible=true');
  await row.click({ button: 'right' });
  await menu.first().waitFor({ state: 'visible', timeout: 4000 });
  const labels = (await menu.locator('.action-label').allTextContents()).map((t) => t.trim());
  await page.keyboard.press('Escape');
  return labels;
};
const input = () => page.locator('.quick-input-widget .quick-input-box input');
const quickInputOpen = () => page.locator('.quick-input-widget').isVisible();
const pickItems = async () => (await page.locator('.quick-input-widget .quick-input-list .monaco-list-row .label-name').allTextContents()).map((t) => t.trim());
const typed = async (text) => {
  await input().waitFor({ state: 'visible', timeout: 10_000 });
  await page.keyboard.press('Control+A');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
};
const connectWithPassword = async (name, password) => {
  await treeRow(name).click();
  await page.keyboard.press('ArrowRight');
  const prompt = page.locator('.quick-input-widget', { hasText: 'Password for' });
  await prompt.waitFor({ state: 'visible', timeout: 20_000 });
  await prompt.locator('input').fill(password);
  await page.keyboard.press('Enter');
};

// ---- the viewer and the results ----
const viewer = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
const text = async (selector) => ((await viewer().locator(selector).first().textContent({ timeout: 4000 }).catch(() => '')) ?? '').trim();
const headerCell = (name) => viewer().locator(`.dbx-hcell:has(.dbx-hname:text-is("${name}"))`);
const headerNames = () => viewer().locator('.dbx-hcell .dbx-hname').allTextContents();
const menuLabelsInPage = async () => (await viewer().locator('.dbx-menu:visible .dbx-menulabel').allTextContents()).map((t) => t.trim());
const cellOf = (row, col) => viewer().locator(`.dbx-row[aria-rowindex="${row + 2}"] .dbx-cell[aria-colindex="${col + 1}"]`);
const cellsOfColumn = async (name) => {
  const place = (await headerNames()).indexOf(name);
  return viewer().locator('body').evaluate((_, p) => {
    const rows = [...document.querySelectorAll('.dbx-row')].filter((r) => r.style.display !== 'none' && r.getAttribute('aria-rowindex'));
    rows.sort((a, b) => Number(a.getAttribute('aria-rowindex')) - Number(b.getAttribute('aria-rowindex')));
    return rows.map((r) => r.querySelector(`.dbx-cell[aria-colindex="${p + 1}"]`)?.textContent ?? null);
  }, place);
};
const settled = async (what) => {
  let quiet = 0;
  for (let i = 0; i < 300; i++) {
    try {
      const cells = await viewer().locator('.dbx-cell:not(.dbx-loading):visible').count();
      const empty = await viewer().locator('.dbx-overlay.dbx-quiet').count();
      const loading = await viewer().locator('.dbx-loading:visible').count();
      const switching = await viewer().locator('.dbx-gridhost[aria-busy="true"]').count();
      if ((cells > 0 || empty > 0) && loading === 0 && switching === 0) {
        if (++quiet >= 2) return;
        await sleep(250);
        continue;
      }
      quiet = 0;
    } catch {
      quiet = 0;
    }
    await sleep(100);
  }
  throw new Error(`rows did not load: ${what}`);
};
const rowsOnScreen = () => viewer().locator('.dbx-row[aria-rowindex]:visible').count();

// ---- the editor ----
const editorBox = () => page.locator('.editor-instance .monaco-editor').first();
const replaceText = async (sql) => {
  await editorBox().click({ position: { x: 300, y: 40 } });
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.type(sql, { delay: 4 });
};
const cellText = async (r, c) => ((await viewer().locator(`.dbx-row[aria-rowindex="${r + 2}"]:visible .dbx-cell[aria-colindex="${c + 1}"]`).textContent({ timeout: 3000 }).catch(() => null)) ?? '').trim();

const portOpen = (p) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: p });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.setTimeout(1500, () => (socket.destroy(), resolve(false)));
  });

try {
  // ---- the MCP server starts with the window: nothing was opened, no SQL file, no DBX view ----
  const listening = await holds(() => portOpen(MCP_PORT), 30_000);
  check('the MCP server is listening after startup, with no SQL file open and the DBX view never shown', listening, `nothing on ${MCP_PORT}`);

  // the server is a setting that can be turned off: the port closes, and opens again when it is turned back on
  writeFileSync(settingsFile, JSON.stringify({ ...saved(), 'dbx.mcp.enabled': false }, null, 2));
  check('turning dbx.mcp.enabled off stops the server', await holds(async () => !(await portOpen(MCP_PORT)), 20_000), 'the port is still open');
  writeFileSync(settingsFile, JSON.stringify({ ...saved(), 'dbx.mcp.enabled': true }, null, 2));
  check('... and turning it on starts it again', await holds(() => portOpen(MCP_PORT), 20_000), 'the port stayed closed');

  await palette('View: Show DBX');
  await treeRow('UI Postgres').waitFor({ timeout: 30_000 });
  await shot('10-groups');

  // ---- groups ----
  const levels = { Lab: await levelOf('Lab'), Local: await levelOf('Local'), pg: await levelOf('UI Postgres'), prod: await levelOf('UI Production'), plain: await levelOf('Plain Postgres') };
  check('a group is a folder: Lab holds Local and UI Production, Local holds UI Postgres', levels.Lab === 1 && levels.Local === 2 && levels.pg === 3 && levels.prod === 2 && levels.plain === 1, levels);
  check('the group row counts its connections', ((await rowNamed('Lab').locator('.label-description').textContent()) ?? '').trim() === '2', await rowNamed('Lab').locator('.label-description').textContent());

  const connLabels = await menuLabels(rowNamed('Plain Postgres'));
  check('the menu of a connection has Rename, Duplicate and Move to Group', ['Rename', 'Duplicate Connection', 'Move to Group…'].every((l) => connLabels.includes(l)), connLabels);
  const groupLabels = await menuLabels(rowNamed('Lab'));
  check('the menu of a group has Rename Group and Remove Group', groupLabels.includes('Rename Group') && groupLabels.includes('Remove Group'), groupLabels);

  // F2 renames; the id stays, so the password, the pins and the MCP allow-list stay
  await rowNamed('Plain Postgres').click();
  await sleep(600); // (the selection reaches the extension, which tells the window F2 may rename it)
  await page.keyboard.press('F2');
  const viaKey = await input().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
  check('F2 on a selected connection opens the rename box', viaKey, 'F2 did nothing');
  if (!viaKey) {
    await palette('DBX: Rename');
    await input().waitFor({ state: 'visible', timeout: 5000 });
  }
  check('F2 asks for the new name, with the old one in the box', (await input().inputValue()) === 'Plain Postgres', await input().inputValue());
  await typed('Renamed Postgres');
  await until('the renamed row', async () => (await rowNamed('Renamed Postgres').count()) === 1);
  const renamed = entry('ui-plain');
  check('the rename keeps the id and writes the new name', renamed?.name === 'Renamed Postgres' && renamed?.id === 'ui-plain', renamed);

  // duplicate
  await contextAction(rowNamed('Renamed Postgres'), 'Duplicate Connection');
  await until('the copy', async () => (await rowNamed('Renamed Postgres (copy)').count()) === 1);
  const all = saved()['dbx.connections'];
  const copy = all.find((c) => c.name === 'Renamed Postgres (copy)');
  const at = all.findIndex((c) => c.id === 'ui-plain');
  check('Duplicate adds a copy with an id of its own, next to the original', copy !== undefined && copy.id !== 'ui-plain' && copy.host === '127.0.0.1' && all[at + 1]?.id === copy.id, all.map((c) => `${c.id}:${c.name}`).join(' | '));

  // move to a group (a new one, nested)
  await contextAction(rowNamed('Renamed Postgres (copy)'), 'Move to Group');
  await until('the group list', async () => (await pickItems()).some((t) => /New group/.test(t)));
  const offered = await pickItems();
  check('Move to Group offers a new group and the ones that exist', offered.some((t) => t === 'Lab') && offered.some((t) => t === 'Lab/Local'), offered);
  await page.locator('.quick-input-widget .quick-input-list .monaco-list-row', { hasText: 'New group' }).first().click();
  await typed('Lab/Copies');
  await until('the copy inside the new group', async () => (await levelOf('Renamed Postgres (copy)')) === 3);
  check('the group is written on the connection', entry(copy.id)?.group === 'Lab/Copies', entry(copy.id));

  // rename the group, then remove it: what is in it moves up
  await contextAction(rowNamed('Copies'), 'Rename Group');
  await typed('Dups');
  await until('the renamed group', async () => (await rowNamed('Dups').count()) === 1);
  check('renaming a group renames it on every connection in it', entry(copy.id)?.group === 'Lab/Dups', entry(copy.id));
  await contextAction(rowNamed('Dups'), 'Remove Group');
  await until('the group gone', async () => (await rowNamed('Dups').count()) === 0);
  check('removing a group keeps its connections, one level up', entry(copy.id)?.group === 'Lab' && (await levelOf('Renamed Postgres (copy)')) === 2, entry(copy.id));
  await shot('11-groups-after');

  // ---- editing one thing ----
  await contextAction(rowNamed('Bad Password'), 'Edit Connection');
  await until('the list of parts', async () => (await pickItems()).includes('Everything'));
  const parts = await pickItems();
  check('Edit Connection asks what to change before anything else', ['Name', 'Server', 'Database', 'User and password', 'Connection security', 'Environment, SSH tunnel and limits', 'Everything'].every((p) => parts.includes(p)), parts);
  await shot('12-edit-parts');
  await page.locator('.quick-input-widget .quick-input-list .monaco-list-row', { has: page.locator('.label-name', { hasText: /^Name$/ }) }).first().click();
  check('changing the name is one question', await holds(async () => /Edit connection: Bad Password/.test((await page.locator('.quick-input-title').textContent()) ?? ''), 5000), await page.locator('.quick-input-title').textContent());
  check('... and it is question 1 of 1', /1\s*\/\s*1/.test((await page.locator('.quick-input-widget').textContent()) ?? ''), await page.locator('.quick-input-widget').textContent());
  await typed('Wrong Password');
  await until('the new name', async () => (await rowNamed('Wrong Password').count()) === 1, 20_000);
  check('the connection was saved as it was, with the new name, without a test in between', entry('ui-bad')?.name === 'Wrong Password' && entry('ui-bad')?.host === '127.0.0.1', entry('ui-bad'));

  // ---- a failed connection has a way out ----
  await connectWithPassword('Wrong Password', 'definitely-wrong');
  const failedRow = page.locator('.sidebar .monaco-list-row', { hasText: /password authentication failed/i }).first();
  await failedRow.waitFor({ timeout: 30_000 });
  check('the failure is a row the person can click', ((await failedRow.getAttribute('title')) ?? (await failedRow.getAttribute('aria-label')) ?? '').length > 0, 'no row');
  await failedRow.click();
  const toast = page.locator('.notifications-toasts');
  await toast.locator('.notification-list-item', { hasText: /Could not connect/ }).first().waitFor({ timeout: 10_000 });
  const toastText = (await toast.textContent()) ?? '';
  check('clicking it offers Re-enter Password, Edit Connection and Show Log', ['Re-enter Password', 'Edit Connection', 'Show Log'].every((l) => toastText.includes(l)), toastText.slice(0, 300));
  await shot('13-failed');
  await toast.locator('.monaco-button', { hasText: 'Re-enter Password' }).first().click();
  const again = page.locator('.quick-input-widget', { hasText: 'Password for' });
  await again.waitFor({ state: 'visible', timeout: 10_000 });
  await again.locator('input').fill(env.DBX_PG_PASSWORD);
  await page.keyboard.press('Enter');
  await treeRow('public').waitFor({ timeout: 30_000 });
  check('with the right password the connection opens, and the tree shows its schemas', (await treeRow('public').count()) > 0, 'no schemas');
  await treeRow('Wrong Password').click();
  await page.keyboard.press('ArrowLeft');

  // ---- the table viewer ----
  await connectWithPassword('UI Postgres', env.DBX_PG_PASSWORD);
  await treeRow('sandbox').waitFor({ timeout: 30_000 });
  await expand('sandbox', 'Tables');
  await expand('Tables', 'items');
  await treeRow('kids').click();
  await settled('kids');
  const kidCols = await headerNames();
  const fk = kidCols.indexOf('item_id');
  const idCol = kidCols.indexOf('id');
  const fkIcon = cellOf(0, fk).locator('.dbx-cell-link:visible');
  check('a foreign key cell shows a link icon that names the referenced table', (await fkIcon.count()) === 1 && /Open the referenced row in items/.test((await fkIcon.getAttribute('title')) ?? ''), await fkIcon.getAttribute('title').catch(() => null));
  check('a cell that is not a foreign key has no link icon', (await cellOf(0, idCol).locator('.dbx-cell-link:visible').count()) === 0);
  await cellOf(0, fk).click({ button: 'right' });
  await viewer().locator('.dbx-menu:visible').waitFor({ timeout: 5000 });
  const cellMenu = await menuLabelsInPage();
  check('a cell of a foreign key offers to go to the row it refers to', cellMenu.some((l) => /Go to the referenced row in items/.test(l)), cellMenu);
  await shot('20-fk-menu');
  await viewer().locator('.dbx-menu:visible .dbx-menuitem', { hasText: 'Go to the referenced row in items' }).first().click();
  await until('the items tab, filtered', async () => /items/.test(await text('.dbx-title')) && (await rowsOnScreen()) === 1, 30_000).catch(() => undefined);
  await settled('items filtered');
  check('following it opens the other table with only that row', (await text('.dbx-title')).includes('items') && (await cellsOfColumn('name')).filter(Boolean).join() === 'alpha', `${await text('.dbx-title')} ${(await cellsOfColumn('name')).join()}`);
  const filterText = await viewer().locator('.dbx-filter-input').inputValue().catch(() => '');
  check('the filter box says which condition it applied', /"?id"?\s*=\s*1/.test(filterText), filterText);
  await shot('21-fk-followed');
  // and back: the rows that refer to this one
  await cellOf(0, (await headerNames()).indexOf('id')).click({ button: 'right' });
  await viewer().locator('.dbx-menu:visible').waitFor({ timeout: 5000 });
  const back = await menuLabelsInPage();
  check('from the referenced row, the rows that refer to it can be listed', back.some((l) => /Rows of kids that refer to this row/.test(l)), back);
  await page.keyboard.press('Escape');

  // clicking the link icon of the cell follows the key too, and updates the items tab that was left hidden (now another row)
  await treeRow('kids').click();
  await settled('kids again');
  const kidIcon = cellOf(1, fk).locator('.dbx-cell-link:visible');
  check('the foreign key cell has a link icon to follow', (await kidIcon.count()) === 1, await cellOf(1, fk).innerHTML().catch(() => ''));
  await kidIcon.first().click();
  await until('the items tab, filtered by the link icon', async () => /items/.test(await text('.dbx-title')) && (await cellsOfColumn('name')).filter(Boolean).join() === 'beta', 30_000).catch(() => undefined);
  await settled('items filtered by the link icon');
  check('clicking the link icon opens the referenced row in items', (await text('.dbx-title')).includes('items') && (await cellsOfColumn('name')).filter(Boolean).join() === 'beta', `${await text('.dbx-title')} ${(await cellsOfColumn('name')).join()}`);
  const filterAgain = await viewer().locator('.dbx-filter-input').inputValue().catch(() => '');
  check('the hidden items tab takes the new filter when it is shown again', /"?id"?\s*=\s*2/.test(filterAgain), filterAgain);
  await shot('21b-fk-link');

  // frozen columns
  const names = await headerNames();
  await (await headerCell('name')).click({ button: 'right' });
  await viewer().locator('.dbx-menu:visible').waitFor({ timeout: 5000 });
  check('the header menu offers to freeze up to the column', (await menuLabelsInPage()).includes('Freeze columns up to here'), await menuLabelsInPage());
  await viewer().locator('.dbx-menu:visible .dbx-menuitem', { hasText: 'Freeze columns up to here' }).first().click();
  await sleep(500);
  const frozenHeaders = await viewer().locator('.dbx-hcell.dbx-frozen').count();
  check('the first columns up to that one are frozen', frozenHeaders === names.indexOf('name') + 1, frozenHeaders);
  const before = await viewer().locator('body').evaluate(() => {
    const pick = (sel) => [...document.querySelectorAll(sel)].map((e) => Math.round(e.getBoundingClientRect().left));
    const row = [...document.querySelectorAll('.dbx-row')].find((r) => r.getAttribute('aria-rowindex') === '2');
    return { head: pick('.dbx-hcell.dbx-frozen'), cell: [...row.querySelectorAll('.dbx-cell.dbx-frozen')].map((e) => Math.round(e.getBoundingClientRect().left)) };
  });
  await viewer().locator('.dbx-viewport').evaluate((v) => { v.scrollLeft = 260; });
  await sleep(500);
  const after = await viewer().locator('body').evaluate(() => {
    const pick = (sel) => [...document.querySelectorAll(sel)].map((e) => Math.round(e.getBoundingClientRect().left));
    const row = [...document.querySelectorAll('.dbx-row')].find((r) => r.getAttribute('aria-rowindex') === '2');
    const free = [...row.querySelectorAll('.dbx-cell:not(.dbx-frozen)')].map((e) => Math.round(e.getBoundingClientRect().left));
    return { head: pick('.dbx-hcell.dbx-frozen'), cell: [...row.querySelectorAll('.dbx-cell.dbx-frozen')].map((e) => Math.round(e.getBoundingClientRect().left)), free: free.slice(0, 3), scroll: document.querySelector('.dbx-viewport').scrollLeft };
  });
  check('scrolling sideways leaves the frozen headers and cells where they were', JSON.stringify(before.head) === JSON.stringify(after.head) && JSON.stringify(before.cell) === JSON.stringify(after.cell) && after.scroll > 0, { before, after });
  const moved = await viewer().locator('body').evaluate(() => {
    const free = [...document.querySelectorAll('.dbx-hcell:not(.dbx-frozen)')].map((e) => Math.round(e.getBoundingClientRect().left));
    return free;
  });
  check('... while the other columns do move', moved.length > 0 && moved.some((x) => x < before.head.at(-1) + 400), moved);
  await shot('22-frozen');

  // sorted and frozen: both come back after the tab is closed
  await viewer().locator('.dbx-viewport').evaluate((v) => { v.scrollLeft = 0; });
  await (await headerCell('qty')).click();
  await settled('sorted by qty');
  check('sorted by qty', (await headerCell('qty').getAttribute('aria-sort')) === 'ascending', await headerCell('qty').getAttribute('aria-sort'));
  await sleep(900); // (the page hands its state to the host a moment after it changes)
  await palette('View: Close All Editors');
  const closed = await holds(async () => (await page.locator('.editor-group-container .tab, .tabs-container .tab').count()) === 0 && (await page.locator('iframe.webview').count()) === 0, 8000);
  check('the tab is really closed before it is opened again (no page is kept alive behind it)', closed, `tabs ${await page.locator('.tabs-container .tab').count()}, webviews ${await page.locator('iframe.webview').count()}`);
  await sleep(500);
  await treeRow('items').click();
  await settled('items again');
  check('the sort is the one the table was left with', (await headerCell('qty').getAttribute('aria-sort')) === 'ascending', await headerCell('qty').getAttribute('aria-sort'));
  check('the frozen columns are too', (await viewer().locator('.dbx-hcell.dbx-frozen').count()) === names.indexOf('name') + 1, await viewer().locator('.dbx-hcell.dbx-frozen').count());
  await shot('23-remembered');

  // unfreezing puts everything back: no frozen class, and no cell left shifted by the scroll it was holding against
  await viewer().locator('.dbx-viewport').evaluate((v) => { v.scrollLeft = 200; });
  await sleep(400);
  await (await headerCell('name')).click({ button: 'right' });
  await viewer().locator('.dbx-menu:visible').waitFor({ timeout: 5000 });
  const unfreeze = viewer().locator('.dbx-menu:visible .dbx-menuitem', { hasText: 'Unfreeze columns' }).first();
  const wasDisabled = await unfreeze.getAttribute('aria-disabled');
  await unfreeze.click();
  // (the rows the grid keeps in reserve are hidden: what counts is what can be seen)
  const snapshot = () => viewer().locator('body').evaluate(() => {
    const seen = (e) => e.getClientRects().length > 0;
    const all = [...document.querySelectorAll('.dbx-cell, .dbx-hcell')];
    return {
      frozen: all.filter((e) => seen(e) && e.classList.contains('dbx-frozen')).length,
      shifted: all.filter((e) => seen(e) && e.style.transform && e.style.transform !== 'none').length,
      reservedFrozen: all.filter((e) => !seen(e) && e.classList.contains('dbx-frozen')).length,
      rows: [...document.querySelectorAll('.dbx-row')].filter(seen).length,
    };
  });
  await holds(async () => (await snapshot()).frozen === 0, 3000);
  const left = { ...(await snapshot()), wasDisabled };
  check('Unfreeze columns leaves no frozen column and no shifted cell', left.frozen === 0 && left.shifted === 0, left);

  // ---- the environment ----
  // close the tab (a command, so it does not depend on where the focus is) and fold the first connection away, so that what is left to
  // open is the production one
  await palette('View: Close All Editors');
  await sleep(800);
  await rowNamed('UI Postgres').click();
  await page.keyboard.press('ArrowLeft');
  await sleep(500);
  await connectWithPassword('UI Production', env.DBX_PG_PASSWORD);
  await expand('sandbox', 'Tables');
  await expand('Tables', 'items');
  await treeRow('items').click();
  await settled('production items');
  check('the viewer of a production connection shows the environment, with its guard', /production/.test(await text('.dbx-env')) && /asks first/.test(await text('.dbx-env')), await text('.dbx-env'));
  check('... and the toolbar is tinted by its color', (await viewer().locator('.dbx-toolbar').getAttribute('data-env')) === 'red', await viewer().locator('.dbx-toolbar').getAttribute('data-env'));
  await shot('30-env');
  await page.keyboard.press('Control+W');

  // ---- the results panel ----
  // (the production connection is the one that is open in the tree: the new query is its)
  await contextAction(page.locator('.sidebar .monaco-list-row', { hasText: /^items/ }).first(), 'New Query');
  await until('the new editor', async () => /items/.test(await page.locator('.editor-instance .view-lines').first().innerText()));
  const bar = (await page.locator('.statusbar').textContent()) ?? '';
  check('the status bar of a SQL editor names the connection, its environment and the database', bar.includes('UI Production [production] · dbx'), bar.slice(0, 200));
  await replaceText('select id, name, qty from sandbox.items order by id;');
  await page.keyboard.press('Control+Enter');
  await until('the rows', async () => (await cellText(0, 0)) !== '', 30_000);
  const find = viewer().locator('.dbx-r-find');
  await until('the filter box', async () => await find.isVisible(), 10_000);
  await find.fill('lta');
  await until('filtered to delta', async () => (await cellText(0, 1)) === 'delta' && (await viewer().locator('.dbx-foot-rows').textContent()).trim().startsWith('1 of'), 10_000).catch(() => undefined);
  check('typing in the result filter keeps the rows that have the text', (await cellText(0, 1)) === 'delta' && (await cellText(1, 1)) === '', `${await cellText(0, 1)} / ${await cellText(1, 1)} / ${await viewer().locator('.dbx-foot-rows').textContent()}`);
  await find.fill('');
  await until('all rows back', async () => (await cellText(4, 1)) !== '', 10_000);
  await viewer().locator('.dbx-hcell:has(.dbx-hname:text-is("name"))').click();
  await until('sorted by name', async () => (await cellText(0, 1)) === 'alpha' && (await cellText(1, 1)) === 'beta', 10_000).catch(() => undefined);
  const byName = [await cellText(0, 1), await cellText(1, 1), await cellText(2, 1), await cellText(3, 1), await cellText(4, 1)];
  check('a click on a header sorts the result by that column', JSON.stringify(byName) === JSON.stringify(['alpha', 'beta', 'delta', 'epsilon', 'gamma']), byName);
  await viewer().locator('.dbx-hcell:has(.dbx-hname:text-is("name"))').click();
  await until('descending', async () => (await cellText(0, 1)) === 'gamma', 10_000).catch(() => undefined);
  check('a second click turns it around', (await cellText(0, 1)) === 'gamma' && (await cellText(4, 1)) === 'alpha', `${await cellText(0, 1)} ... ${await cellText(4, 1)}`);
  await shot('40-result-sorted');

  // ---- the timeout ----
  settings['dbx.sql.timeoutSeconds'] = 2;
  writeFileSync(settingsFile, JSON.stringify({ ...saved(), 'dbx.sql.timeoutSeconds': 2, 'dbx.sql.notifyAfterSeconds': 1 }, null, 2));
  await sleep(1500);
  await replaceText('select pg_sleep(8);');
  const started = Date.now();
  await page.keyboard.press('Control+Enter');
  await until('the query is stopped', async () => /Stopped|Cancel|Failed/.test(await text('.dbx-r-status')), 12_000);
  const took = Date.now() - started;
  check('a query past dbx.sql.timeoutSeconds is stopped (2 s limit on a 8 s query)', took < 6500, `${took} ms, status "${await text('.dbx-r-status')}"`);
  await viewer().locator('.dbx-tabbtn', { hasText: 'Messages' }).click();
  await until('the message', async () => (await viewer().locator('.dbx-m-line').count()) > 0);
  const said = (await viewer().locator('.dbx-m-line').allTextContents()).join(' ');
  check('the message says the limit was the reason', /ran for more than 2 seconds/.test(said), said);
  await shot('41-timeout');
  // a run that lasted more than dbx.sql.notifyAfterSeconds says so when it ends, but only when nobody is looking at the window
  const focused = await page.evaluate(() => document.hasFocus());
  const noticed = await holds(async () => /was stopped after/.test((await page.locator('.notifications-toasts').textContent()) ?? ''), 5000);
  check(`the notice about a long run is shown only with the window in the background (it was ${focused ? 'in front: no notice' : 'in the background: a notice'})`, noticed === !focused, `focused ${focused}, notice ${noticed}`);

  // (the other half, the notice when the window is in the background, is in the integration suite: phase4 "timeout"; here the window is
  // one Playwright keeps in focus)
  // (the connection that was refused on purpose is logged as an error too)
  const jsErrors = problems.filter((p) => /table-viewer|dbx|vscode-webview/i.test(p) && !/Failed to load resource|DevTools|Could not connect to Wrong Password/.test(p));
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
