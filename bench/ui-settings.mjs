// Drives the real VS Code UI through the DBX Settings hub: open it from the palette, browse the
// sections, search, change values in both scopes, and turn the MCP server on — checking the
// settings file each time, since the hub writes the same keys the native Settings editor does.
// Usage: node bench/ui-settings.mjs [out=<dir>]
import { spawn } from 'node:child_process';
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

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-settings-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
const userDir = join(scratch, 'user', 'User');
mkdirSync(userDir, { recursive: true });
const settingsFile = join(userDir, 'settings.json');
writeFileSync(settingsFile, JSON.stringify({
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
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
const until = async (read, ok, ms = 10_000) => {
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

  // A setting a connection overrides says so, instead of the change looking like it did nothing.
  await nav('SQL Editor').click();
  await page.waitForTimeout(400);
  const timeoutRow = await field('dbx.sql.timeoutSeconds').textContent();
  check('dbx.sql.timeoutSeconds names the connection overriding it', (timeoutRow ?? '').includes('Overridden in 1'), timeoutRow ?? '');

  // Search narrows to the matching sections.
  await frame().locator('.st-search-input').fill('export');
  await page.waitForTimeout(400);
  check('searching “export” keeps the Export section', (await section('export').count()) === 1);
  check('…and hides the others', (await section('sql').count()) === 0);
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
  await section('appearance').locator('.st-theme-card[data-theme="gruvbox"]').click();
  check('picking Gruvbox writes dbx.theme', await until(() => saved()['dbx.theme'] === 'gruvbox', Boolean), JSON.stringify(saved()['dbx.theme']));
  await shot('02-appearance');

  // MCP: the banner tells the truth, and turning it on starts the server.
  await nav('MCP Server').click();
  await page.waitForTimeout(500);
  const off = (await section('mcp').textContent()) ?? '';
  check('the MCP banner says it is off', off.includes('Nothing is listening'), off.slice(0, 80));
  await field('dbx.mcp.enabled').locator('input[type="checkbox"]').check();
  const on = await until(async () => (await section('mcp').textContent()) ?? '', (t) => t.includes('Running on'), 15_000);
  check('turning MCP on shows it running', (on ?? '').includes('Running on'), (on ?? '').slice(0, 120));
  await shot('03-mcp');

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

  const findings = await audit(page);
  check('no accessibility findings on the hub page', findings.length === 0, describe(findings));
} finally {
  killTree(child);
}
console.log(failed === 0 ? 'ui-settings: all checks passed' : `ui-settings: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);