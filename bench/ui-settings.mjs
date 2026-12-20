// Drives the real VS Code UI through the DBX Settings hub: open it from the palette, browse the
// sections, search, change values in both scopes, and turn the MCP server on — checking the
// settings file each time, since the hub writes the same keys the native Settings editor does.
// Usage: node bench/ui-settings.mjs [out=<dir>]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { audit, describe } from './axe.mjs';
import { codeExePath, killTree } from './codeExe.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-settings');
mkdirSync(shots, { recursive: true });
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const l10nEs = JSON.parse(readFileSync(join(root, 'l10n', 'bundle.l10n.es.json'), 'utf8'));
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});
const mcpPort = await freePort();

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-settings-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
const userDir = join(scratch, 'user', 'User');
mkdirSync(userDir, { recursive: true });
// The SQLite connection gets a real database file with one table, so it can connect for real and
// the export page further down has something to export. node:sqlite is built into Node 24 (CI).
let notesTable = false;
try {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(scratch, 'notes.db'));
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO notes VALUES (1, 'first'), (2, 'second');");
  db.close();
  notesTable = true;
} catch {
  writeFileSync(join(scratch, 'notes.db'), ''); // an empty file is still a valid, empty SQLite database
}const settingsFile = join(userDir, 'settings.json');
writeFileSync(settingsFile, JSON.stringify({
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'dbx.mcp.port': mcpPort,
  'dbx.connections': [
    { name: 'Shop PG', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'shop', user: 'shop', environment: 'production', color: 'red', confirmWrites: true, limits: { queryTimeoutSeconds: 5 } },
    { name: 'Notes', engine: 'sqlite', database: join(scratch, 'notes.db') },
    { name: 'Cache', engine: 'redis', host: '127.0.0.1', port: 6379, database: 0 },
  ],
}, null, 2));
const saved = () => JSON.parse(readFileSync(settingsFile, 'utf8'));
const workspaceSaved = () => {
  const file = join(workspace, '.vscode', 'settings.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
};

const port = 9347;
const child = spawn(executablePath, [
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
], { stdio: 'ignore' });

let browser;
for (let i = 0; i < 60 && !browser; i++) {
  try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); } catch { await new Promise((r) => setTimeout(r, 500)); }
}
if (!browser) throw new Error('could not attach to VS Code');
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench'));
  if (!page) await new Promise((r) => setTimeout(r, 500));
}
if (!page) throw new Error('workbench window not found');
await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
};
const shot = async (name) => {
  await page.waitForTimeout(500);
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
const frame = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
/** The settings page's own frame (for measurements): the vscode-webview frame whose body is the page, not the shell around it. */
const settingsFrame = async () => {
  for (const f of page.frames()) {
    if (!f.url().startsWith('vscode-webview://')) continue;
    try {
      if ((await f.locator('iframe#active-frame').count()) === 0 && (await f.locator('.st-main').isVisible().catch(() => false))) return f;
    } catch {
      // a frame that is being replaced
    }
  }
  throw new Error('the settings page frame did not show up');
};
const nav = (label) => frame().locator('.st-nav-item', { hasText: label }).first();
const section = (id) => frame().locator(`#section-${id}`);
const field = (key) => frame().locator(`.st-field[data-key="${key}"]`);
/** A button of the modal dialog that is showing (VS Code's own confirmation dialogs). */
const dialogButton = (label) => page.locator('.monaco-dialog-box .dialog-buttons .monaco-button', { hasText: new RegExp(`^${label}$`) }).first();
/** Closes a modal editor (settings.json opens as one over the hub) via its X, discarding if it asks. */
const closeModalEditor = async () => {
  const modal = page.locator('.monaco-modal-editor-block');
  if (!(await modal.isVisible().catch(() => false))) return;
  await modal.locator('.codicon-close').first().click().catch(() => {});
  await page.waitForTimeout(600);
  await dismissDialog();
  await page.waitForTimeout(400);
  if (await modal.isVisible().catch(() => false)) {
    await modal.locator('.monaco-editor').first().click().catch(() => {});
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    await dismissDialog();
  }
};
/** Dismisses a modal dialog if one is showing; returns its text. A save-changes prompt is discarded. */
const dismissDialog = async () => {
  const box = page.locator('.monaco-dialog-box');
  if (!(await box.isVisible().catch(() => false))) return '';
  const text = (await box.textContent().catch(() => '')) ?? '';
  await page.locator('.monaco-dialog-box .dialog-buttons .monaco-button', { hasText: /^Don't Save$/ }).first().click({ timeout: 2500 }).catch(() => {});
  await page.waitForTimeout(400);
  if (await box.isVisible().catch(() => false)) await dialogButton('Cancel').click({ timeout: 2500 }).catch(() => {});
  await page.waitForTimeout(400);
  if (await box.isVisible().catch(() => false)) await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  return text;
};/** The joined text of the toasts showing, once one of them contains `text` (case-insensitive). */
const toastWith = async (text) =>
  until(async () => ((await page.locator('.notification-toast').allInnerTexts().catch(() => [])).join(' ')), (t) => t.toLowerCase().includes(text.toLowerCase()), 8000);
/** Types into the quick input that is showing and presses Enter (the wizards' and pickers' text box). */
const quickInput = async (value) => {
  const input = page.locator('.quick-input-widget input').first();
  await input.waitFor({ state: 'visible', timeout: 10_000 });
  await input.click();
  await page.keyboard.press('Control+A');
  if (value) await page.keyboard.type(value);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
};
/** The connection card whose heading is exactly `name`. */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const card = (name) =>
  section('connections')
    .locator('.st-card')
    .filter({ has: frame().locator('.st-card-name', { hasText: new RegExp(`^${escapeRe(name)}$`) }) })
    .first();const until = async (read, ok, ms = 10_000) => {
  const end = Date.now() + ms;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (ok(value)) return value;
    await page.waitForTimeout(250);
  }
  return value;
};

try {
  await palette('DBX: Open Settings');
  await frame().locator('.st-title').waitFor({ timeout: 30_000 });
  await frame().locator('.st-nav-item').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800);
  check('the hub opens with its sections', (await frame().locator('.st-nav-item').count()) >= 8, String(await frame().locator('.st-nav-item').count()));
  check('connection cards show every connection', (await section('connections').locator('.st-card').count()) === 3, String(await section('connections').locator('.st-card').count()));
  check('the production card carries its badges', ((await section('connections').locator('.st-card').first().textContent()) ?? '').includes('Asks before changing'));
  await shot('01-connections');

  // Opening it again reveals the same tab instead of stacking a second hub.
  await palette('DBX: Open Settings');
  await page.waitForTimeout(700);
  check('opening the hub again reuses its tab', (await page.locator('.tab', { hasText: 'DBX Settings' }).count()) === 1, String(await page.locator('.tab', { hasText: 'DBX Settings' }).count()));

  // A setting a connection overrides says so, instead of the change looking like it did nothing.
  await nav('SQL Editor').click();
  await page.waitForTimeout(400);
  const timeoutRow = await field('dbx.sql.timeoutSeconds').textContent();
  check('dbx.sql.timeoutSeconds names the connection overriding it', (timeoutRow ?? '').includes('Overridden in 1'), timeoutRow ?? '');
  await field('dbx.sql.timeoutSeconds').locator('.st-chip-link').click();
  await page.waitForTimeout(700);
  const jumped = await settingsFrame().then((fr) =>
    fr.evaluate(() => {
      const main = document.querySelector('.st-main').getBoundingClientRect();
      const s = document.getElementById('section-connections').getBoundingClientRect();
      return s.top >= main.top - 2 && s.top < main.bottom;
    }),
  );
  check('the override chip jumps to the Connections section', jumped);

  // Search narrows to the matching sections.
  await frame().locator('.st-search-input').fill('export');
  await page.waitForTimeout(400);
  check('searching “export” keeps the Export section', (await section('export').count()) === 1);
  check('…and hides the others', (await section('sql').count()) === 0);
  await frame().locator('.st-search-input').fill('');
  await page.waitForTimeout(300);

  // Search also finds a setting by its key fragment and a connection by name, and says when nothing matches.
  await frame().locator('.st-search-input').fill('notifyAfter');
  await page.waitForTimeout(400);
  check('searching a key fragment finds its field', (await field('dbx.sql.notifyAfterSeconds').count()) === 1);
  await frame().locator('.st-search-input').fill('Shop PG');
  await page.waitForTimeout(400);
  check('searching a connection name finds its card', (await section('connections').locator('.st-card').count()) >= 1);
  await frame().locator('.st-search-input').fill('zzzz-no-match');
  await page.waitForTimeout(400);
  check('a search with no match says so', ((await frame().locator('.st-empty').textContent()) ?? '').includes('No settings match'));
  await frame().locator('.st-search-input').fill('');
  await page.waitForTimeout(300);

  // A toggle writes the user setting, immediately.
  await nav('Explorer').click();
  await page.waitForTimeout(400);
  await field('dbx.explorer.showSystemSchemas').locator('input[type="checkbox"]').check();
  check('toggling “System schemas” writes dbx.explorer.showSystemSchemas', await until(() => saved()['dbx.explorer.showSystemSchemas'] === true, Boolean));

  // A number is committed on change, and an out-of-range one is refused with the reason.
  await nav('SQL Editor').click();
  await page.waitForTimeout(400);
  const timeout = field('dbx.sql.timeoutSeconds').locator('input[type="number"]');
  await timeout.fill('5');
  await timeout.press('Enter');
  check('setting the query timeout writes dbx.sql.timeoutSeconds', await until(() => saved()['dbx.sql.timeoutSeconds'] === 5, Boolean), JSON.stringify(saved()['dbx.sql.timeoutSeconds']));
  await timeout.fill('-1');
  await timeout.press('Enter');
  await page.waitForTimeout(600);
  check('an out-of-range number is refused in place', ((await field('dbx.sql.timeoutSeconds').textContent()) ?? '').includes('at least 0'));
  check('…and the saved value is untouched', saved()['dbx.sql.timeoutSeconds'] === 5);

  // The workspace scope is offered, and application settings stay user-only there.
  await frame().locator('.st-scope[data-scope="workspace"]').click();
  await page.waitForTimeout(300);
  await nav('MCP Server').click();
  await page.waitForTimeout(400);
  check('dbx.mcp.port is disabled in the workspace scope', await field('dbx.mcp.port').locator('input').isDisabled());
  await frame().locator('.st-scope[data-scope="global"]').click();
  await page.waitForTimeout(300);

  // The appearance gallery applies a theme, and the page recolors with it.
  await nav('Appearance').click();
  await page.waitForTimeout(500);
  const themeIds = await section('appearance').locator('.st-theme-card').evaluateAll((cards) => cards.map((c) => c.dataset.theme));
  check('the Matrix and Zenburn themes are gone', !themeIds.includes('matrix') && !themeIds.includes('zenburn'), themeIds.join(', '));
  const tipButton = section('appearance').locator('.st-tip-button');
  const tipBubble = section('appearance').locator('.st-tip-bubble');
  check('custom theme folder has a JSON format tooltip', (await tipButton.count()) === 1 && ((await tipBubble.textContent()) ?? '').includes('"background"') && ((await tipBubble.locator('code').textContent()) ?? '').includes('"theme"'));
  await tipButton.focus();
  check('the theme JSON tooltip shows on focus', (await tipBubble.evaluate((el) => getComputedStyle(el).visibility)) === 'visible');
  // Count the theme stylesheets the host sends: picking a theme must paint it once and settle,
  // not flash the old theme and the new one back and forth (which also ate the next click).
  await settingsFrame().then((fr) => fr.evaluate(() => {
    window.__themePaints = 0;
    window.addEventListener('message', (e) => { if (e.data?.type === 'dbx.theme') window.__themePaints++; });
  })).catch(() => {});
  const themePaints = () => settingsFrame().then((fr) => fr.evaluate(() => window.__themePaints ?? -1)).catch(() => -1);
  await section('appearance').locator('.st-theme-card[data-theme="gruvbox"]').click();
  check('picking Gruvbox writes dbx.theme', await until(() => saved()['dbx.theme'] === 'gruvbox', Boolean), JSON.stringify(saved()['dbx.theme']));
  await shot('02-appearance');

  // Hovering a theme previews it on this page without saving; leaving restores the saved one.
  const themeBg = async () => settingsFrame().then((fr) => fr.evaluate(() => getComputedStyle(document.body).getPropertyValue('--vscode-editor-background').trim()));
  const appliedBg = await themeBg();
  await page.waitForTimeout(1200);
  const paints = await themePaints();
  check('picking Gruvbox settles without repainting other themes', paints >= 0 && paints <= 2 && (await themeBg()) === appliedBg, `paints=${paints}`);
  // A second pick straight after the first takes effect (the flicker used to swallow it).
  await section('appearance').locator('.st-theme-card[data-theme="tokyonight"]').click();
  check('picking a second theme right after the first works', await until(() => saved()['dbx.theme'] === 'tokyonight', Boolean), JSON.stringify(saved()['dbx.theme']));
  await section('appearance').locator('.st-theme-card[data-theme="gruvbox"]').click();
  check('…and picking the first one again takes effect', await until(() => saved()['dbx.theme'] === 'gruvbox', Boolean), JSON.stringify(saved()['dbx.theme']));
  await section('appearance').locator('.st-theme-card[data-theme="tokyonight"]').hover();
  await page.waitForTimeout(800);
  const previewBg = await themeBg();
  check('hovering a theme previews it without saving', previewBg !== appliedBg && saved()['dbx.theme'] === 'gruvbox', `${appliedBg} -> ${previewBg}`);
  await frame().locator('.st-search-input').hover();
  await page.waitForTimeout(800);
  check('leaving the gallery restores the saved theme', (await themeBg()) === appliedBg);
  await section('appearance').locator('.st-theme-card[data-theme="default"]').click();
  check('picking "Editor colors" writes dbx.theme back to the default', await until(() => saved()['dbx.theme'] === 'default', Boolean), JSON.stringify(saved()['dbx.theme']));  await section('appearance').locator('button', { hasText: 'Open custom themes folder' }).first().click();
  const themesDir = join(userDir, 'globalStorage', `${pkg.publisher}.${pkg.name}`.toLowerCase(), 'themes');
  check('Open custom themes folder creates the folder with an example theme', await until(() => existsSync(join(themesDir, 'my-theme.json')), Boolean, 10_000));
  await page.bringToFront();
  await page.waitForTimeout(500);

  // MCP: the banner tells the truth, and turning it on starts the server.
  await nav('MCP Server').click();
  await page.waitForTimeout(500);
  const off = (await section('mcp').textContent()) ?? '';
  check('the MCP banner says it is off', off.includes('Nothing is listening'), off.slice(0, 80));
  await field('dbx.mcp.enabled').locator('input[type="checkbox"]').check();
  const on = await until(async () => (await section('mcp').textContent()) ?? '', (t) => t.includes('Running on'), 15_000);
  check('turning MCP on shows it running', (on ?? '').includes('Running on'), (on ?? '').slice(0, 120));
  await shot('03-mcp');

  // ---- every field: set it through the page, then restore its default through the page ----
  const matrix = [
    ['dbx.connection.timeoutSeconds', 'Connections', 'number', 42],
    ['dbx.sql.transactionMode', 'SQL Editor', 'select', 'manual'],
    ['dbx.sql.timeoutSeconds', 'SQL Editor', 'number', 7],
    ['dbx.sql.notifyAfterSeconds', 'SQL Editor', 'number', 3],
    ['dbx.sql.parameters', 'SQL Editor', 'bool', false],
    ['dbx.sql.maxRows', 'SQL Editor', 'number', 12345],
    ['dbx.sql.maxResultMB', 'SQL Editor', 'number', 64],
    ['dbx.sql.intellisense.enabled', 'SQL Editor', 'bool', false],
    ['dbx.sql.completion.keywordCase', 'SQL Editor', 'select', 'upper'],
    ['dbx.sql.format.keywordCase', 'SQL Editor', 'select', 'lower'],
    ['dbx.sql.format.lineWidth', 'SQL Editor', 'number', 80],
    ['dbx.sql.historySize', 'SQL Editor', 'number', 0],
    ['dbx.table.maxCellChars', 'Tables and Charts', 'number', 8192],
    ['dbx.chart.maxRows', 'Tables and Charts', 'number', 10000],
    ['dbx.table.warnAutoSave', 'Tables and Charts', 'bool', false],
    ['dbx.export.header', 'Export', 'bool', false],
    ['dbx.export.nullText', 'Export', 'text', 'NULL'],
    ['dbx.export.newline', 'Export', 'select', 'lf'],
    ['dbx.explorer.showSystemSchemas', 'Explorer', 'bool', true],
    ['dbx.explorer.cacheSeconds', 'Explorer', 'number', 60],
    ['dbx.savedQueries.folder', 'Saved Queries', 'text', join(scratch, 'myqueries')],
    ['dbx.mcp.port', 'MCP Server', 'number', 47866],
    ['dbx.mcp.maxRows', 'MCP Server', 'number', 500],
    ['dbx.mcp.defaultRows', 'MCP Server', 'number', 50],
    ['dbx.mcp.timeoutSeconds', 'MCP Server', 'number', 10],
    ['dbx.mcp.enabled', 'MCP Server', 'bool', false],
  ];
  for (const [key, label, kind, value] of matrix) {
    await nav(label).click();
    await page.waitForTimeout(250);
    const row = field(key);
    await row.waitFor({ timeout: 10_000 }).catch(() => {});
    if (kind === 'bool') {
      const box = row.locator('input[type="checkbox"]');
      if (value) await box.check();
      else await box.uncheck();
    } else if (kind === 'select') {
      await row.locator('select.st-select').selectOption(String(value));
    } else if (kind === 'segments') {
      const t = String(value)[0].toUpperCase() + String(value).slice(1);
      await row.locator('button.st-seg', { hasText: new RegExp(`^${t}$`) }).click();
    } else if (kind === 'number') {
      const input = row.locator('input[type="number"]');
      await input.fill(String(value));
      await input.press('Enter');
    } else {
      const input = row.locator('input[type="text"]');
      await input.fill(String(value));
      await input.press('Tab');
    }
    const wrote = await until(() => saved()[key], (v) => v === value, 8000);
    check(`setting ${key} writes ${JSON.stringify(value)}`, wrote === value, JSON.stringify(saved()[key]));
    if (key === 'dbx.export.nullText') {
      const input = row.locator('input[type="text"]');
      await input.fill('a"b');
      await input.press('Tab');
      await page.waitForTimeout(600);
      check('NULL text with a quote is refused in place and the saved value stands', ((await row.textContent()) ?? '').includes('quotes') && saved()[key] === 'NULL');
    }
    await row.locator('.st-reset').click({ timeout: 8000 });
    const cleared = await until(() => saved()[key], (v) => v === undefined, 8000);
    check(`restoring ${key} removes the user value`, cleared === undefined, JSON.stringify(saved()[key]));
  }

  // The field test restored dbx.mcp.port to its default, which may collide with a DBX MCP server running in another window: use the free port again.
  await nav('MCP Server').click();
  await page.waitForTimeout(300);
  const portInput = field('dbx.mcp.port').locator('input[type="number"]');
  await portInput.fill(String(mcpPort));
  await portInput.press('Enter');
  await until(() => saved()['dbx.mcp.port'], (v) => v === mcpPort, 8000);

  // ---- the workspace scope writes to the workspace file, and only there ----
  await frame().locator('.st-scope[data-scope="workspace"]').click();
  await page.waitForTimeout(300);
  await nav('Tables and Charts').click();
  await page.waitForTimeout(400);
  check('dbx.table.warnAutoSave is disabled in the workspace scope', await field('dbx.table.warnAutoSave').locator('input[type="checkbox"]').isDisabled());
  await nav('Saved Queries').click();
  await page.waitForTimeout(400);
  check('dbx.savedQueries.folder is disabled in the workspace scope', await field('dbx.savedQueries.folder').locator('input[type="text"]').isDisabled());
  await nav('SQL Editor').click();
  await page.waitForTimeout(400);
  const wsTimeout = field('dbx.sql.timeoutSeconds').locator('input[type="number"]');
  await wsTimeout.fill('9');
  await wsTimeout.press('Enter');
  check('a workspace edit lands in the workspace settings, not the user ones', (await until(() => workspaceSaved()['dbx.sql.timeoutSeconds'], (v) => v === 9, 8000)) === 9 && saved()['dbx.sql.timeoutSeconds'] === undefined, JSON.stringify(workspaceSaved()));
  await field('dbx.sql.timeoutSeconds').locator('.st-reset').click({ timeout: 8000 });
  check('restoring the default in the workspace scope removes the workspace value', (await until(() => workspaceSaved()['dbx.sql.timeoutSeconds'], (v) => v === undefined, 8000)) === undefined, JSON.stringify(workspaceSaved()));
  await frame().locator('.st-scope[data-scope="global"]').click();
  await page.waitForTimeout(300);

  // ---- connection cards act on the store through the existing commands ----
  const connNames = () => (saved()['dbx.connections'] ?? []).map((c) => c.name);
  const connEntry = (name) => (saved()['dbx.connections'] ?? []).find((c) => c.name === name);
  await nav('Connections').click();
  await page.waitForTimeout(500);

  await card('Notes').locator('button', { hasText: 'Duplicate' }).click();
  check('Duplicate adds a copy', await until(() => connNames().length, (n) => n === 4, 8000) === 4, JSON.stringify(connNames()));
  await card('Notes (copy)').locator('button', { hasText: 'Remove' }).click();
  await page.locator('.monaco-dialog-box').waitFor({ timeout: 10_000 });
  await dialogButton('Remove').click();
  check('Remove (confirmed) deletes the copy', (await until(() => connNames().length, (n) => n === 3, 8000)) === 3, JSON.stringify(connNames()));

  await card('Cache').locator('button', { hasText: 'Rename' }).click();
  await quickInput('Cache2');
  check('Rename writes the new name', await until(() => connNames().includes('Cache2'), Boolean, 8000), JSON.stringify(connNames()));
  await card('Cache2').locator('button', { hasText: 'Rename' }).click();
  await quickInput('Cache');
  check('renaming back works', await until(() => connNames().includes('Cache') && !connNames().includes('Cache2'), Boolean, 8000), JSON.stringify(connNames()));

  await card('Notes').locator('button', { hasText: 'Group' }).click();
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'New group' }).first().click();
  await quickInput('Lab');
  check('Group… creates the group and puts the connection in it', await until(() => connEntry('Notes')?.group, (g) => g === 'Lab', 8000) === 'Lab', JSON.stringify(connEntry('Notes')));
  await card('Notes').locator('button', { hasText: 'Group' }).click();
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'No group' }).first().click();
  check('Group… can take it back out', (await until(() => connEntry('Notes')?.group, (g) => g === undefined, 8000)) === undefined, JSON.stringify(connEntry('Notes')));
  // Connect/Disconnect against the real (local) SQLite file.
  const notesStatus = async () => ((await card('Notes').locator('.st-status-badge').textContent()) ?? '').trim();
  await card('Notes').locator('button', { hasText: 'Connect' }).click();
  check('Connect opens the SQLite connection', (await until(notesStatus, (t) => t === 'Connected', 15_000)) === 'Connected');
  await card('Notes').locator('button', { hasText: 'Disconnect' }).click();
  check('Disconnect closes it again', (await until(notesStatus, (t) => t === 'Disconnected', 15_000)) === 'Disconnected');

  await card('Notes').locator('button', { hasText: 'Change database' }).click();
  check('Change database on a SQLite file answers (nothing to change, or the recovery offer for a missing file)', (await toastWith('database file')) !== '');
  await page.locator('.notification-toast').filter({ hasText: 'Could not connect' }).locator('.codicon-close').click().catch(() => {});
  await page.waitForTimeout(400);

  await card('Shop PG').locator('button', { hasText: 'Connect' }).first().click();
  check('Connect on an unreachable card surfaces the recovery offer', (await toastWith('Could not connect to Shop PG')) !== '');
  await page.locator('.notification-toast').filter({ hasText: 'Could not connect' }).locator('.codicon-close').click().catch(() => {});
  await page.waitForTimeout(400);

  await card('Notes').locator('button', { hasText: 'Edit' }).click();
  await page.locator('.quick-input-widget').waitFor({ state: 'visible', timeout: 10_000 });
  const editPlaceholder = (await page.locator('.quick-input-widget input').first().getAttribute('placeholder').catch(() => '')) ?? '';
  check('Edit opens the “what to change” picker', editPlaceholder.includes('What do you want to change in Notes?'), editPlaceholder);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('cancelling Edit changes nothing', connNames().length === 3 && connEntry('Notes')?.group === undefined);

  await section('connections').locator('button', { hasText: 'Add connection' }).first().click();
  await page.locator('.quick-input-widget .monaco-list-row').first().waitFor({ timeout: 10_000 });
  const kinds = (await page.locator('.quick-input-widget .monaco-list-row').allInnerTexts()).join(' ');
  check('Add connection opens the engine list', kinds.includes('PostgreSQL') && kinds.includes('Redis') && kinds.includes('MongoDB'), kinds.slice(0, 160));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('cancelling Add changes nothing', connNames().length === 3);

  await section('connections').locator('button', { hasText: 'Add from a connection string' }).first().click();
  await page.locator('.quick-input-widget input').first().waitFor({ state: 'visible', timeout: 10_000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check('cancelling Add from URL changes nothing', connNames().length === 3);

  await section('connections').locator('button', { hasText: 'Edit connections JSON' }).first().click();
  await page.waitForTimeout(1500);
  await shot('07-edit-json');
  const modalText = (await page.locator('.monaco-modal-editor-block').textContent().catch(() => '')) ?? '';
  const tabsText = (await page.locator('.tab').allInnerTexts().catch(() => [])).join(' ');
  check('Edit connections JSON opens settings.json', modalText.includes('dbx.connections') || tabsText.includes('settings.json'), (modalText || tabsText).slice(0, 160));
  // settings.json opens as a modal editor over the hub: close it to put the hub back on top.
  await closeModalEditor();
  await shot('08-after-json-close');
  const strayDialog = await dismissDialog();
  check('closing settings.json leaves no dialog behind', strayDialog === '', strayDialog.slice(0, 160));

  // ---- MCP: share, copy, rotate — the token never reaches the page, so these go through its commands ----
  await nav('MCP Server').click();
  await page.waitForTimeout(500);
  await field('dbx.mcp.enabled').locator('input[type="checkbox"]').check();
  check('turning MCP back on shows it running', await until(async () => ((await section('mcp').textContent()) ?? '').includes('Running on'), Boolean, 15_000));
  await section('mcp').locator('button', { hasText: 'Choose connections to share' }).first().click();
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'Shop PG' }).first().waitFor({ timeout: 10_000 });
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'Shop PG' }).first().click();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  check('choosing connections writes dbx.mcp.connections', await until(() => saved()['dbx.mcp.connections'], (v) => Array.isArray(v) && v.includes('Shop PG'), 8000).then((v) => Array.isArray(v) && v.includes('Shop PG')), JSON.stringify(saved()['dbx.mcp.connections']));
  check('the banner counts the shared connection', await until(async () => ((await section('mcp').textContent()) ?? '').includes('for 1 connection(s)'), Boolean, 8000));
  for (const label of ['Copy token', 'Copy the command for Claude Code', 'Copy a .mcp.json entry']) {
    await section('mcp').locator('button', { hasText: label }).first().click();
    check(`${label} copies (toast)`, (await toastWith('copied')) !== '', label);
    await page.waitForTimeout(300);
  }
  await section('mcp').locator('button', { hasText: 'New token' }).first().click();
  await page.locator('.monaco-dialog-box').waitFor({ timeout: 10_000 });
  check('New token asks first', ((await page.locator('.monaco-dialog-box').textContent()) ?? '').includes('Make a new token?'));
  await dialogButton('Cancel').click();
  await page.waitForTimeout(500);
  check('cancelling New token keeps the server running', ((await section('mcp').textContent()) ?? '').includes('Running on'));
  await section('mcp').locator('button', { hasText: 'New token' }).first().click();
  await page.locator('.monaco-dialog-box').waitFor({ timeout: 10_000 });
  await dialogButton('Make New Token').click();
  check('a new token restarts the server', await until(async () => ((await section('mcp').textContent()) ?? '').includes('Running on'), Boolean, 15_000));
  await section('mcp').locator('button', { hasText: 'Copy token' }).first().click();
  check('the rotated token copies', (await toastWith('copied')) !== '');
  // ---- narrow panels: resize the window and measure the reflow (the page must never scroll sideways) ----
  const measure = () =>
    settingsFrame().then((f) =>
      f.evaluate(() => {
        const main = document.querySelector('.st-main');
        const field = document.querySelector('.st-field');
        const cards = document.querySelector('.st-cards');
        return {
          width: document.documentElement.clientWidth,
          mainOverflow: main ? main.scrollWidth - main.clientWidth : 0,
          cardsOverflow: cards ? cards.scrollWidth - cards.clientWidth : 0,
          fieldColumns: field ? getComputedStyle(field).gridTemplateColumns.split(' ').length : -1,
          navDirection: document.querySelector('.st-nav') ? getComputedStyle(document.querySelector('.st-nav')).flexDirection : '',
          navScrolls: document.querySelector('.st-nav') ? document.querySelector('.st-nav').scrollWidth > document.querySelector('.st-nav').clientWidth : false,
        };
      }),
    );
  // Resizing the window does not resize the panel 1:1 (the sidebars keep their widths), so converge on the panel width itself.
  const resizePanelTo = async (target) => {
    let vw = 1280;
    await page.setViewportSize({ width: vw, height: 950 });
    await page.waitForTimeout(700);
    for (let i = 0; i < 5; i++) {
      const m = await measure();
      if (Math.abs(m.width - target) < 24) return m;
      vw = Math.max(360, vw + (target - (m.width || target)));
      await page.setViewportSize({ width: vw, height: 950 });
      await page.waitForTimeout(700);
    }
    return measure();
  };
  const at620 = await resizePanelTo(620);
  check('at a ~620px panel the fields stack in one column and nothing overflows sideways', at620.fieldColumns === 1 && at620.mainOverflow <= 1 && at620.cardsOverflow <= 1, JSON.stringify(at620));
  check('at a ~620px panel the section nav becomes a horizontal strip', at620.navDirection === 'row', at620.navDirection);
  await shot('04-narrow-620');
  const at340 = await resizePanelTo(340);
  check('at a ~340px panel there is still no sideways overflow (cards included)', at340.mainOverflow <= 1 && at340.cardsOverflow <= 1, JSON.stringify(at340));
  await shot('05-narrow-340');
  // A short panel (a horizontal split) compacts its header instead of eating half the height.
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.waitForTimeout(900);
  const short = await settingsFrame().then((f) =>
    f.evaluate(() => ({ height: document.documentElement.clientHeight, headPad: getComputedStyle(document.querySelector('.st-head')).paddingTop })),
  );
  check('at a short panel height the header compacts', short.headPad === '8px', JSON.stringify(short));
  await shot('06-short');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(800);

  // ---- a real export seeds the remembered choices; the hub can forget them again ----
  if (notesTable) {
    await palette('DBX: Export');
    await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'Notes' }).first().waitFor({ timeout: 10_000 });
    await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'Notes' }).first().click();
    const expFrame = () => page.frameLocator('iframe.webview.ready').last().frameLocator('iframe#active-frame');
    await expFrame().locator('.ex-head').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1000);
    await expFrame().locator('button', { hasText: 'Select all' }).first().click();
    const chosen = await until(async () => expFrame().locator('.ex-object.ex-on').count(), (n) => n >= 1, 15_000);
    check('the seeded table can be chosen in the export page', chosen >= 1, String(chosen));
    // the copy toasts from the MCP checks stack over the footer's Export button: clear them first
    await palette('Notifications: Clear All Notifications');
    await page.waitForTimeout(700);
    await expFrame().locator('.ex-button.ex-primary', { hasText: 'Export' }).first().click();
    if (await page.locator('.monaco-dialog-box').isVisible().catch(() => false)) await dialogButton('Continue').click().catch(() => {});
    const exported = await until(async () => ((await expFrame().locator('body').textContent()) ?? '').includes('Exported'), Boolean, 30_000);
    check('the export runs', exported === true);
    await shot('09-after-export');
    // Close the export tab so the hub is the only panel left for the helpers below.
    await palette('Close Editor');
    await page.waitForTimeout(800);
    await palette('DBX: Open Settings');
    await frame().locator('.st-title').waitFor({ timeout: 15_000 });
    await nav('Export').click();
    await page.waitForTimeout(500);
    check('the hub now says the export page remembers its choices', ((await section('export').textContent()) ?? '').includes('remembers the choices'));
    await section('export').locator('button', { hasText: 'Forget remembered' }).first().click();
    check('forgetting flips the note back to the settings', await until(async () => ((await section('export').textContent()) ?? '').includes('starts from these settings'), Boolean, 8000));
  } else {
    console.log('skip the export-remembered flow: node:sqlite unavailable to seed the demo table');
  }
  // ---- support actions and the saved-queries folder buttons ----
  await nav('Support').click();
  await page.waitForTimeout(400);
  await section('support').locator('button', { hasText: 'Show Log' }).first().click();
  check(
    'Show Log opens the Output panel',
    await until(
      async () => {
        const t = (await page.locator('.panel .tab.active').textContent().catch(() => '')) ?? '';
        const o = await page.locator('.output-view').count().catch(() => 0);
        return t.includes('Output') || o > 0;
      },
      Boolean,
      8000,
    ),
  );
  await palette('View: Toggle Panel');
  await page.waitForTimeout(500);
  await nav('Support').click();
  await page.waitForTimeout(300);
  await section('support').locator('button', { hasText: 'Copy diagnostics' }).first().click();
  check('Copy diagnostics copies (toast)', (await toastWith('copied')) !== '');
  await section('support').locator('button', { hasText: 'Open settings.json' }).first().click();
  await page.waitForTimeout(1500);
  const modalText2 = (await page.locator('.monaco-modal-editor-block').textContent().catch(() => '')) ?? '';
  const jsonTab2 = (await page.locator('.tab.active').textContent().catch(() => '')) ?? '';
  check('Open settings.json focuses the file', modalText2.includes('dbx.connections') || jsonTab2.includes('settings.json'), (modalText2 || jsonTab2).slice(0, 160));
  await closeModalEditor();
  await dismissDialog();

  await nav('Saved Queries').click();
  await page.waitForTimeout(400);
  await section('queries').locator('button', { hasText: 'Choose folder' }).first().click();
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(700);
  if (await page.locator('.monaco-dialog-box').isVisible().catch(() => false)) await dialogButton('Cancel').click().catch(() => {});
  await page.waitForTimeout(500);
  check('cancelling the folder picker changes nothing', saved()['dbx.savedQueries.folder'] === undefined, JSON.stringify(saved()['dbx.savedQueries.folder']));
  await section('queries').locator('button', { hasText: 'Open folder' }).first().click();
  await page.waitForTimeout(1200);
  await page.bringToFront();
  check('opening the saved queries folder leaves the hub working', (await frame().locator('.st-title').count()) === 1);
  // ---- the language setting overrides VS Code's display language and auto restores it ----
  await nav('Appearance').click();
  await page.waitForTimeout(500);
  {
    const languageField = field('dbx.language');
    check('the Language setting is in Appearance and starts at auto', (await languageField.locator('select').inputValue()) === 'auto');
    const choices = await languageField.locator('option').allInnerTexts();
    check(
      'the Language choices offer auto, English and every translated language',
      choices.length === 10 && choices.includes('Auto (VS Code language)') && choices.includes('English') && choices.includes('Español') && choices.includes('简体中文'),
      choices.join(', '),
    );
    await languageField.locator('select').selectOption('es');
    check('choosing Spanish writes dbx.language', await until(() => saved()['dbx.language'] === 'es', Boolean, 8000), JSON.stringify(saved()['dbx.language']));
    check(
      'the settings page switches to Spanish at once',
      await until(async () => ((await frame().locator('.st-title').textContent()) ?? '').trim() === l10nEs['DBX Settings'], Boolean, 8000),
    );
    check(
      'the settings tab title follows the language',
      await until(async () => (await page.locator('.tab', { hasText: l10nEs['DBX Settings'] }).count()) === 1, Boolean, 5000).catch(() => false),
    );
    check(
      'the section names and Language label are in Spanish',
      ((await frame().locator('.st-nav-item').first().textContent()) ?? '').includes(l10nEs['Connections']) &&
        ((await field('dbx.language').textContent()) ?? '').includes(l10nEs['Language']),
    );
    check('the page declares its language', (await (await settingsFrame()).evaluate(() => document.documentElement.lang)) === 'es');
    // A host notice proves the extension host translates with the chosen language too.
    await frame().locator('.st-nav-item', { hasText: l10nEs['Explorer'] }).first().click();
    await page.waitForTimeout(500);
    const sys = field('dbx.explorer.showSystemSchemas').locator('input[type="checkbox"]');
    await sys.check();
    check('a setting change after switching language saves', await until(() => saved()['dbx.explorer.showSystemSchemas'] === true, Boolean, 8000));
    check(
      'the host notice is in Spanish',
      await until(async () => ((await frame().locator('.st-status').textContent()) ?? '').trim() === l10nEs['Saved'], Boolean, 5000),
      ((await frame().locator('.st-status').textContent()) ?? '').trim(),
    );
    // Back to auto: the English display language is restored.
    await frame().locator('.st-nav-item', { hasText: l10nEs['Appearance'] }).first().click();
    await page.waitForTimeout(500);
    await field('dbx.language').locator('select').selectOption('auto');
    check('choosing auto writes dbx.language', await until(() => saved()['dbx.language'] === 'auto', Boolean, 8000), JSON.stringify(saved()['dbx.language']));
    check(
      "auto returns the settings page to VS Code's language",
      await until(async () => ((await frame().locator('.st-title').textContent()) ?? '').trim() === 'DBX Settings', Boolean, 8000),
    );
    const autoValue = await until(async () => {
      const select = field('dbx.language').locator('select');
      return (await select.count()) > 0 ? await select.inputValue() : '';
    }, (v) => v === 'auto', 5000);
    check('the Language value is auto again', autoValue === 'auto', autoValue);
  }

  const findings = await audit(page);
  check('no accessibility findings on the hub page', findings.length === 0, describe(findings));
} finally {
  killTree(child);
}
console.log(failed === 0 ? 'ui-settings: all checks passed' : `ui-settings: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);