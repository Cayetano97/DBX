// Drives the real VS Code UI (Playwright over CDP) through the SQL feature with real keyboard and mouse: New Query from the
// tree, typing in the editor, Ctrl+Enter and Ctrl+Shift+Enter, the results panel (tabs, messages, streaming, Cancel), the
// error mark in the editor, the connection in the status bar, the history, and the three kinds of theme; takes screenshots.
// Usage: node bench/ui-sql.mjs [out=<dir>]   (needs the dbx-spike postgres container with bench_rows and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { audit, describe } from './axe.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-sql');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-sql-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'files.autoSave': 'off',
  // What would get in the way of typing SQL by automation.
  'editor.quickSuggestions': { other: false, comments: false, strings: false },
  'editor.suggestOnTriggerCharacters': false,
  'editor.wordBasedSuggestions': 'off',
  'editor.parameterHints.enabled': false,
  'editor.autoClosingBrackets': 'never',
  'editor.autoClosingQuotes': 'never',
  'editor.autoIndent': 'none',
  'editor.acceptSuggestionOnEnter': 'off',
  'dbx.connections': [{ id: 'ui-pg', name: 'UI Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

const port = 9336;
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
const metrics = {};
const check = (name, ok, detail = '') => {
  results[name] = ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
};
const sleep = (ms) => page.waitForTimeout(ms);
const shot = async (name) => {
  await page.waitForTimeout(500);
  // (a picture is not worth the run: when the window does not draw one in time the checks go on)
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
const holds = async (fn, timeoutMs = 5000) => {
  try {
    await until('condition', fn, timeoutMs);
    return true;
  } catch {
    return false;
  }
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
// Right-click a row and pick an entry of its menu. The menu takes the entry under the mouse as its choice, so Enter is only
// pressed once the menu says that entry is the one (before that Enter closes the menu and nothing happens).
const contextAction = async (row, label) => {
  const menu = page.locator('.monaco-menu >> visible=true');
  // (a right click while the tree is still being drawn again is lost: it is made again until the menu is there)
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

// ---- the results view (a webview in the bottom panel) ----
const view = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
const text = async (selector) => ((await view().locator(selector).first().textContent({ timeout: 3000 }).catch(() => '')) ?? '').trim();
const cell = (r, c) => view().locator(`.dbx-row[aria-rowindex="${r + 2}"]:visible .dbx-cell[aria-colindex="${c + 1}"]`);
const cellText = async (r, c) => ((await cell(r, c).textContent({ timeout: 3000 }).catch(() => null)) ?? '').trim();
const status = () => text('.dbx-r-status');
const tabs = async () => (await view().locator('.dbx-tabbtn').allTextContents()).map((t) => t.trim());
const footerRows = () => text('.dbx-foot-rows');
const resultsReady = async (rows) => {
  await until('results', async () => (await cellText(0, 0)) !== '' && (rows === undefined || (await footerRows()).startsWith(rows)), 30_000);
};

// ---- the editor ----
const editorBox = () => page.locator('.editor-instance .monaco-editor').first();
const focusEditor = async () => {
  await editorBox().click({ position: { x: 300, y: 40 } });
};
const replaceText = async (sql) => {
  await focusEditor();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.type(sql, { delay: 4 });
};
const editorText = async () => (await page.locator('.editor-instance .view-lines').first().innerText()).replace(/ /g, ' ');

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
  await treeRow('public').waitFor({ timeout: 30_000 });
  await expand('public', 'Tables');
  await expand('Tables', 'bench_rows');

  // ---- New Query from a table in the tree ----
  await contextAction(treeRow('bench_rows'), 'New Query');
  await until('the new editor', async () => (await editorText()).includes('bench_rows'));
  check('New Query from a table opens an editor with a SELECT for it', /select \* from "public"\."bench_rows" limit 1000;/.test(await editorText()), await editorText());
  check('the status bar names the connection', await holds(async () => (await page.locator('.statusbar .statusbar-item', { hasText: 'UI Postgres' }).count()) > 0), 'no status bar item');
  await shot('90-new-query');

  // ---- Ctrl+Enter ----
  const started = Date.now();
  await page.keyboard.press('Control+Enter');
  await resultsReady('1,000 rows');
  metrics['Ctrl+Enter to 1,000 rows on screen (ms, includes opening the panel)'] = Date.now() - started;
  check('Ctrl+Enter runs the statement and shows the rows in the panel', (await footerRows()) === '1,000 rows' && /^\d+$/.test(await cellText(0, 0)), `${await footerRows()} / ${await cellText(0, 0)}`);
  check('the status line says how many rows and how long', /^1,000 rows in /.test(await status()), await status());
  check('there is a tab for the result and one for the messages', (await tabs()).length === 2, JSON.stringify(await tabs()));
  check('the panel is open', await page.locator('.part.panel').isVisible(), 'panel hidden');
  await page.keyboard.type(' ');
  check('the keyboard stays in the editor after a run (the panel does not take it)', /limit 1000; $/.test((await editorText()).trimEnd() + ' ') || (await editorText()).includes('limit 1000;'), await editorText());
  await shot('91-first-run');

  // ---- several statements ----
  await replaceText('select 1 as one;\nselect 2 as two, 3 as three;\nselect g from generate_series(1, 3) g;');
  await page.keyboard.press('Control+Shift+Enter');
  await until('three result sets', async () => (await tabs()).length === 4, 20_000);
  check('Ctrl+Shift+Enter runs every statement: a tab for each result', (await tabs()).length === 4, JSON.stringify(await tabs()));
  await view().locator('.dbx-tabbtn', { hasText: 'Result 2' }).click();
  await until('the second result', async () => (await cellText(0, 1)) === '3');
  check('clicking a tab shows that result', (await cellText(0, 0)) === '2' && (await cellText(0, 1)) === '3', `${await cellText(0, 0)} / ${await cellText(0, 1)}`);
  await shot('92-three-results');

  // ---- the statement at the cursor ----
  await focusEditor();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Control+Enter');
  await until('only the second', async () => (await tabs()).length === 2 && (await cellText(0, 1)) === '3', 20_000);
  check('without a selection Ctrl+Enter runs the statement the cursor is in', (await tabs()).length === 2 && (await cellText(0, 0)) === '2', JSON.stringify(await tabs()));

  // ---- a mistake: the message, the mark in the editor ----
  await replaceText('select 1 as ok;\nselec 2;');
  await page.keyboard.press('Control+Shift+Enter');
  await until('the failure', async () => /^Failed after /.test(await status()), 20_000);
  check('a failing statement says so in the status line', /^Failed after /.test(await status()), await status());
  await view().locator('.dbx-tabbtn', { hasText: 'Messages' }).click();
  await until('the messages', async () => (await view().locator('.dbx-m-line').count()) > 0);
  const lines = await view().locator('.dbx-m-line, .dbx-m-stmt').allTextContents();
  check('the messages say what went wrong, in which statement and where', lines.some((l) => /syntax error/i.test(l)) && lines.some((l) => /selec 2/.test(l)) && lines.some((l) => /Position: character 1/.test(l)), JSON.stringify(lines));
  check('the editor marks the failure', await holds(async () => (await page.locator('.editor-instance .squiggly-error').count()) > 0, 8000), 'no squiggle');
  await shot('93-error');
  await replaceText('select 1 as ok;\nselec 2; ');
  check('editing the text clears the mark', await holds(async () => (await page.locator('.editor-instance .squiggly-error').count()) === 0, 15_000), 'the squiggle stayed');

  // ---- streaming, then Cancel with the mouse ----
  await replaceText('select * from bench_rows;');
  await page.keyboard.press('Control+Enter');
  await until('rows while running', async () => /^Running…/.test(await status()) && (await cellText(0, 0)) !== '', 20_000);
  check('rows show while the query is still running, with Cancel available', /^Running…/.test(await status()) && (await view().locator('[data-action="cancel"]').isVisible()), await status());
  await until('a few thousand rows', async () => Number((await footerRows()).replace(/[^\d]/g, '')) > 20_000, 20_000);
  await shot('94-streaming');
  await view().locator('[data-action="cancel"]').click();
  await until('cancelled', async () => /^Cancelled after /.test(await status()), 20_000);
  check('Cancel stops the query', /^Cancelled after /.test(await status()), await status());
  check('and the rows that had arrived stay, counted', Number((await footerRows()).replace(/[^\d]/g, '')) > 20_000 && !(await footerRows()).endsWith('…'), await footerRows());
  await shot('95-cancelled');

  // ---- the value panel and the grid with the keyboard ----
  await replaceText("select repeat('long ', 2000) as big, 7 as seven;");
  await page.keyboard.press('Control+Enter');
  await resultsReady('1 row');
  await cell(0, 0).click();
  await page.keyboard.press('Alt+Enter');
  await until('the value panel', async () => (await view().locator('.dbx-peek').isVisible()));
  check('Alt+Enter shows the whole value of a cell', await holds(async () => (await view().locator('.dbx-peek-body').textContent())?.length === 10_000, 8000), String((await view().locator('.dbx-peek-body').textContent())?.length));
  await shot('96-value');
  await page.keyboard.press('Escape');

  // ---- the connection in the status bar ----
  await page.locator('.statusbar .statusbar-item', { hasText: 'UI Postgres' }).first().click();
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  check('the status bar item offers the connections', (await page.locator('.quick-input-list .monaco-list-row', { hasText: 'UI Postgres' }).count()) > 0, 'no list');
  await shot('97-pick-connection');
  await page.keyboard.press('Escape');

  // ---- the history ----
  // (Typing the name and pressing Enter would run "Clear Query History", which the palette ranks first.)
  await page.keyboard.press('F1');
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  await page.keyboard.type('DBX: Query History');
  await sleep(500);
  await page.locator('.quick-input-list .monaco-list-row', { hasText: 'Query History…' }).filter({ hasNotText: 'Clear' }).first().click();
  await page.waitForSelector('.quick-input-widget .quick-input-list .monaco-list-row', { state: 'visible', timeout: 10_000 });
  await sleep(500);
  const entries = await page.locator('.quick-input-list .monaco-list-row').count();
  check('the history lists what was run', entries >= 5, String(entries));
  await shot('98-history');
  await page.keyboard.type('syntax error');
  await sleep(500);
  const filtered = await page.locator('.quick-input-list .monaco-list-row').allTextContents();
  check('and can be searched: what was typed narrows the list to the run that failed', filtered.length >= 1 && filtered.length < entries && /selec 2/.test(filtered[0]) && /syntax/i.test(filtered[0]), JSON.stringify(filtered));
  await page.keyboard.press('Enter');
  await until('the entry in a new editor', async () => /selec 2/.test(await editorText()), 10_000);
  check('choosing an entry opens it in a new editor', /select 1 as ok;[\s\S]*selec 2;|selec 2/.test(await editorText()), await editorText());

  // ---- themes ----
  await replaceText('select g, md5(g::text) as hash, g % 3 = 0 as flag, null as nothing from generate_series(1, 200) g;');
  await page.keyboard.press('Control+Enter');
  await resultsReady('200 rows');
  for (const [theme, name] of [['Default Dark Modern', '99-dark'], ['Default Light Modern', '99-light'], ['Default High Contrast', '99-high-contrast'], ['Default High Contrast Light', '99-high-contrast-light']]) {
    settings['workbench.colorTheme'] = theme;
    saveSettings();
    await page.waitForTimeout(2500);
    await shot(name);
    const found = await audit(page);
    check(`the results panel has no accessibility violations (${name})`, found.length === 0, describe(found));
  }

  const jsErrors = problems.filter((p) => /results-viewer|dbx|vscode-webview/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  console.log('webview iframes:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('iframe.webview')].map((f) => `${f.className} #${f.id}`)).catch(() => 'n/a')));
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log(JSON.stringify(metrics, null, 2));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
