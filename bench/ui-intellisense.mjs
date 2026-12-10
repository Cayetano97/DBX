// Drives the real VS Code UI (Playwright over CDP) through IntelliSense with real keyboard and mouse: the suggestions that
// open while typing (tables, columns, joins by foreign key), accepting one, parameter help, hover, Format Document and the
// four kinds of theme; takes screenshots.
// Usage: node bench/ui-intellisense.mjs [out=<dir>]   (needs the dbx-spike postgres container with bench_rows and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-intellisense');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-intellisense-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'files.autoSave': 'off',
  // What a person has: suggestions that open while typing. What would put characters of its own in the way is off.
  'editor.quickSuggestions': { other: 'on', comments: 'off', strings: 'off' },
  'editor.suggestOnTriggerCharacters': true,
  'editor.acceptSuggestionOnEnter': 'on',
  'editor.wordBasedSuggestions': 'off',
  'editor.parameterHints.enabled': true,
  'editor.autoClosingBrackets': 'never',
  'editor.autoClosingQuotes': 'never',
  'editor.autoIndent': 'none',
  'dbx.connections': [{ id: 'ui-pg', name: 'UI Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

/** SQL through the container: the test tables with a foreign key between them, made before the connection is opened. */
const psql = (sql) => execFileSync('docker', ['exec', '-i', 'dbx-spike-pg', 'psql', '-U', 'dbx', '-d', 'dbx', '-v', 'ON_ERROR_STOP=1', '-c', sql], { stdio: 'pipe' });
psql('DROP TABLE IF EXISTS public.ui_child; DROP TABLE IF EXISTS public.ui_parent; CREATE TABLE public.ui_parent (id integer PRIMARY KEY, label text); CREATE TABLE public.ui_child (id integer PRIMARY KEY, parent_id integer REFERENCES public.ui_parent (id), note text);');

const port = 9337;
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
  await page.waitForTimeout(400);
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
    await page.waitForTimeout(40);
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
// Right-click a row and pick an entry of its menu: Enter is only pressed once the menu says that entry is the one.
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

// ---- the editor and its suggestions ----
const editorBox = () => page.locator('.editor-instance .monaco-editor').first();
const focusEditor = async () => {
  await editorBox().click({ position: { x: 300, y: 40 } });
};
// (the editor draws its spaces as non-breaking ones)
const editorText = async () => (await page.locator('.editor-instance .view-lines').first().innerText()).replace(/ /g, ' ');
const clear = async () => {
  await focusEditor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
};
/** Types the way a person does, letter by letter, so that the suggestions open and narrow as they would. */
const typeSlowly = async (text) => {
  await page.keyboard.type(text, { delay: 35 });
};
const suggestWidget = () => page.locator('.suggest-widget.visible');
const rows = () => page.locator('.suggest-widget .monaco-list-row');
const suggestions = async () => (await rows().allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
const focusedSuggestion = async () => ((await page.locator('.suggest-widget .monaco-list-row.focused').first().innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
const closeWidgets = async () => {
  await page.keyboard.press('Escape');
  await sleep(150);
};

try {
  // (the window is still settling when it first answers: the command is tried again if the view does not come up)
  for (let attempt = 1; ; attempt++) {
    await palette('View: Show DBX');
    if (await treeRow('UI Postgres').waitFor({ timeout: 8000 }).then(() => true, () => false)) break;
    if (attempt === 4) throw new Error('the DBX view did not open');
    await page.keyboard.press('Escape');
    await sleep(1000);
  }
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
  await contextAction(treeRow('bench_rows'), 'New Query');
  await until('the new editor', async () => (await editorText()).includes('bench_rows'));
  await sleep(800); // the lists of the connection load in the background when its editor opens

  // ---- tables ----
  await clear();
  await typeSlowly('select * from ben');
  const lastLetter = Date.now();
  try {
    await suggestWidget().waitFor({ state: 'visible', timeout: 10_000 });
  } catch {
    await page.keyboard.press('Control+Space'); // the catalog may not have been loaded on the first typing
    await suggestWidget().waitFor({ state: 'visible', timeout: 30_000 });
  }
  await until('bench_rows among the suggestions', async () => (await focusedSuggestion()).startsWith('bench_rows'), 10_000);
  metrics['the right table suggested, from the last letter typed (ms)'] = Date.now() - lastLetter;
  const tables = await suggestions();
  check('typing in FROM suggests the tables, with what they are and how big', tables.length > 0 && tables[0].startsWith('bench_rows') && /table · ~10M rows/.test(tables[0]), JSON.stringify(tables.slice(0, 3)));
  await shot('100-tables');
  await page.keyboard.press('Enter');
  const accepted = await holds(async () => (await editorText()).trim() === 'select * from bench_rows', 3000);
  check('Enter accepts the suggestion', accepted, JSON.stringify({ text: await editorText(), widget: await suggestWidget().count(), focus: await page.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`) }));

  // ---- columns after an alias ----
  await typeSlowly(' b where b.');
  await until('the columns of bench_rows', async () => (await suggestions()).some((s) => s.startsWith('customer_id')), 10_000);
  const columns = await suggestions();
  check('a dot after an alias suggests its columns, in the order of the table', columns[0]?.startsWith('id') && columns[1]?.startsWith('customer_id') && /bigint · not null · key/.test(columns[0]), JSON.stringify(columns.slice(0, 3)));
  check('and only its columns', columns.every((c) => !/^(select|where|count)\b/i.test(c)), JSON.stringify(columns.slice(0, 8)));
  await shot('101-columns');
  await typeSlowly('cust');
  await until('the list narrowed', async () => (await focusedSuggestion()).startsWith('customer_id'), 5000);
  await page.keyboard.press('Enter');
  check('typing narrows the list and Enter inserts the column', await holds(async () => (await editorText()).trim() === 'select * from bench_rows b where b.customer_id', 3000), await editorText());
  await closeWidgets();

  // ---- the clauses that can follow, in the case being written ----
  await clear();
  await typeSlowly('select * from bench_rows b ');
  await page.keyboard.press('Control+Space');
  await suggestWidget().waitFor({ state: 'visible', timeout: 30_000 });
  const clauses = await suggestions();
  check('after a table the clauses that can follow are offered, in the case being written', clauses.length > 8 && clauses.every((c) => c === c.toLowerCase()) && clauses.some((c) => c.startsWith('cross join')), JSON.stringify(clauses.slice(0, 8)));
  for (const [typed, expected] of [['wh', 'where'], ['gr', 'group by'], ['or', 'order by'], ['le', 'left join']]) {
    await typeSlowly(typed);
    await until(`${expected} focused`, async () => (await focusedSuggestion()).startsWith(expected), 5000).catch(() => undefined);
    check(`typing ${typed} brings ${expected} to the top`, (await focusedSuggestion()).startsWith(expected), await focusedSuggestion());
    for (let i = 0; i < typed.length; i++) await page.keyboard.press('Backspace');
    await sleep(150);
  }
  await closeWidgets();

  // ---- a schema of 5,500 tables and views: the list is cut and asked for again as the name is typed ----
  await clear();
  await typeSlowly('select * from scale');
  const dot = Date.now();
  await page.keyboard.type('.');
  // A schema of 5,500 objects may still be loading on the first dot (the widget then says there are no suggestions):
  // ask again until the list has rows.
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      await suggestWidget().waitFor({ state: 'visible', timeout: 5000 });
    } catch {}
    if ((await rows().count()) > 0) break;
    await page.keyboard.press('Control+Space');
    await page.waitForTimeout(1000);
  }
  await until('the first of the tables', async () => (await focusedSuggestion()).startsWith('t_00001'), 30_000);
  metrics['the dot after a schema of 5,500 objects, until the suggestions are on screen (ms)'] = Date.now() - dot;
  const big = await suggestions();
  check('a schema of 5,500 objects lists its tables from the first one by name', big[0]?.startsWith('t_00001') && big[1]?.startsWith('t_00002') && /table/.test(big[0]), JSON.stringify(big.slice(0, 3)));
  await shot('108-large-schema');
  await typeSlowly('t_0042');
  const narrowAt = Date.now();
  await until('the name narrowed', async () => (await focusedSuggestion()).startsWith('t_0042') || (await suggestions()).some((s) => s.startsWith('t_00420')), 10_000);
  metrics['the last letter of a name in a schema of 5,500 objects, until the list has narrowed (ms)'] = Date.now() - narrowAt;
  check('typing the name narrows the list', (await suggestions()).some((s) => /^t_0042/.test(s)), JSON.stringify((await suggestions()).slice(0, 5)));
  await closeWidgets();

  // ---- a join through a foreign key ----
  await clear();
  await typeSlowly('select * from ui_child c join ');
  await page.keyboard.press('Control+Space'); // after a space nothing opens by itself: nothing has been typed of the name yet
  await suggestWidget().waitFor({ state: 'visible', timeout: 30_000 });
  await until('the related table first', async () => (await focusedSuggestion()).startsWith('ui_parent'), 10_000);
  const related = await suggestions();
  check('after JOIN the table the foreign key points at comes first', related[0]?.startsWith('ui_parent') && /foreign key/.test(related[0]), JSON.stringify(related.slice(0, 3)));
  await shot('102-join');
  await page.keyboard.press('Enter');
  await typeSlowly(' p on ');
  await page.keyboard.press('Control+Space');
  await until('the condition of the foreign key',async () => (await focusedSuggestion()).startsWith('c.parent_id = p.id'), 10_000);
  const condition = await suggestions();
  check('after ON the condition of the foreign key is the first suggestion', condition[0]?.startsWith('c.parent_id = p.id'), JSON.stringify(condition.slice(0, 3)));
  await shot('103-on');
  await page.keyboard.press('Enter');
  check('accepting it writes the condition', await holds(async () => /join ui_parent p on c\.parent_id = p\.id/.test((await editorText()).replace(/\s+/g, ' ')), 3000), await editorText());
  await closeWidgets();

  // ---- parameter help ----
  await clear();
  await typeSlowly('select round(coalesce(a, 1), ');
  await page.locator('.parameter-hints-widget.visible').waitFor({ state: 'visible', timeout: 10_000 });
  const hints = ((await page.locator('.parameter-hints-widget.visible').innerText()) ?? '').replace(/\s+/g, ' ');
  check('typing a parenthesis in a call shows its parameters, the one being typed marked', /round\(x, scale\)/.test(hints) && (await page.locator('.parameter-hints-widget .parameter.active').first().innerText()) === 'scale', hints);
  await shot('104-parameters');
  await closeWidgets();

  // ---- hover ----
  await clear();
  await typeSlowly('select customer_id from bench_rows b where b.id > 0');
  await closeWidgets();
  await page.locator('.editor-instance .view-line span span', { hasText: 'bench_rows' }).first().hover();
  await page.locator('.monaco-hover:not(.hidden)').first().waitFor({ state: 'visible', timeout: 10_000 });
  await until('the hover with the table', async () => /customer_id/.test((await page.locator('.monaco-hover:not(.hidden)').first().innerText()) ?? ''), 10_000);
  const hover = ((await page.locator('.monaco-hover:not(.hidden)').first().innerText()) ?? '').replace(/\s+/g, ' ');
  check('hovering a table shows what it is and its columns', /public\.bench_rows/.test(hover) && /~10M rows/.test(hover) && /customer_id\s+integer\s+not null/.test(hover), hover.slice(0, 200));
  await shot('105-hover');
  await page.mouse.move(5, 5);
  await sleep(300);
  await page.locator('.editor-instance .view-line span span', { hasText: 'customer_id' }).first().hover();
  await until('the hover with the column', async () => /b\.customer_id/.test((await page.locator('.monaco-hover:not(.hidden)').first().innerText().catch(() => '')) ?? ''), 10_000);
  const columnHover = ((await page.locator('.monaco-hover:not(.hidden)').first().innerText()) ?? '').replace(/\s+/g, ' ');
  check('hovering a column shows its type', /integer · not null/.test(columnHover), columnHover.slice(0, 200));
  await page.mouse.move(5, 5);

  // ---- formatting ----
  await clear();
  await page.keyboard.type('select a,b,c from t join u on t.id=u.id where x=1 and y in (select z from w where q=2) order by a', { delay: 4 });
  await closeWidgets();
  const started = Date.now();
  // A palette miss (wrong row, or the editor not active) leaves the text untouched: retry the command
  // a few times instead of spending the whole wait on a format that never ran. The wait scales on
  // shared runners through DBX_BENCH_TIMEOUT_SCALE (the ui job sets it to 3).
  const timeoutScale = Number(process.env.DBX_BENCH_TIMEOUT_SCALE ?? 1) || 1;
  let formattedText = false;
  for (let attempt = 0; attempt < 3 && !formattedText; attempt++) {
    await palette('Format Document');
    formattedText = await until('the formatted text', async () => (await editorText()).includes('where x = 1'), 10_000 * timeoutScale).then(() => true, () => false);
  }
  if (!formattedText) throw new Error('timed out waiting for the formatted text');
  metrics['Format Document, from the command to the text changed (ms)'] = Date.now() - started;
  const formatted = (await editorText()).split('\n').map((l) => l.trimEnd());
  check('Format Document lays the query out', formatted[0] === 'select a, b, c' && formatted[1] === 'from t' && formatted[2] === 'join u on t.id = u.id' && formatted[3] === 'where x = 1', JSON.stringify(formatted.slice(0, 5)));
  await shot('106-formatted');
  await page.keyboard.press('Control+Z');
  await until('the text as it was', async () => (await editorText()).startsWith('select a,b,c from t'), 5000);
  check('and one undo brings back what was there', (await editorText()).startsWith('select a,b,c from t'), await editorText());

  // ---- themes ----
  await clear();
  for (const [theme, name] of [['Default Dark Modern', '107-dark'], ['Default Light Modern', '107-light'], ['Default High Contrast', '107-high-contrast'], ['Default High Contrast Light', '107-high-contrast-light']]) {
    settings['workbench.colorTheme'] = theme;
    saveSettings();
    await page.waitForTimeout(2500);
    await clear();
    await typeSlowly('select * from ben');
    await suggestWidget().waitFor({ state: 'visible', timeout: 30_000 });
    await shot(name);
    await closeWidgets();
  }

  const jsErrors = problems.filter((p) => /dbx|intellisense/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  try {
    psql('DROP TABLE IF EXISTS public.ui_child; DROP TABLE IF EXISTS public.ui_parent;');
  } catch {
    // the next run starts by dropping them
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log(JSON.stringify(metrics, null, 2));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
