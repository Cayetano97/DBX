// Drives the real VS Code UI (Playwright + Electron) through the connection wizard and the object tree, taking screenshots.
// Usage: node bench/ui-smoke.mjs [out=<dir>]   (needs the dbx-spike containers and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
// Custom dialogs live in the DOM, so Playwright can click their buttons (native ones would not be reachable).
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
writeFileSync(join(scratch, 'user', 'User', 'settings.json'), JSON.stringify({ 'window.dialogStyle': 'custom' }));

// VS Code does not like Playwright's Electron launcher, so start it ourselves with a debugging port and attach over CDP.
const port = 9333;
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
const app = {
  close: async () => {
    killTree(child);
  },
};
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
const quickInputTitle = async () => (await page.locator('.quick-input-title').first().textContent().catch(() => '')) ?? '';
// Typing before the next step is on screen would land in the previous one, so wait for the step counter first.
const waitStep = (n, total = 8) =>
  page.waitForFunction(([step]) => document.querySelector('.quick-input-title')?.textContent?.includes(`(${step}/`), [n], { timeout: 30_000 });
const answer = async (step, text, total = 8) => {
  await waitStep(step, total);
  await page.waitForSelector('.quick-input-widget input', { state: 'visible' });
  await page.keyboard.press('Control+A');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
};
const accept = async (step, total = 8) => {
  await waitStep(step, total);
  await page.keyboard.press('Enter');
};
const proposed = () => page.locator('.quick-input-widget input').first().inputValue();
// A row of a quick pick, by the label it shows.
const engineRow = (label) => page.locator('.quick-input-widget .monaco-list-row', { hasText: label }).first();

try {
  await palette('View: Show DBX');
  await page.waitForSelector('text=No connections yet', { timeout: 20_000 });
  await shot('01-welcome');

  await page.getByRole('button', { name: 'Add Connection' }).or(page.getByText('Add Connection').first()).first().click();
  await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  console.log('wizard title:', await quickInputTitle());
  await shot('02-wizard-engine');
  // The engine pick above carries no step counter (it is not a wizard question): the questions after it are 1..8.
  // Click the row itself: a blind Enter races the pick taking keyboard focus — the rows are in the
  // DOM before the keystrokes land, and Enter then takes whichever row is highlighted.
  await engineRow('PostgreSQL').click();
  await answer(1, '127.0.0.1');
  await waitStep(2);
  await shot('03-wizard-port');
  await answer(2, '55432');
  await answer(3, 'dbx');
  await answer(4, 'dbx');
  await waitStep(5);
  await page.keyboard.type(env.DBX_PG_PASSWORD);
  await shot('04-wizard-password');
  await page.keyboard.press('Enter');
  await waitStep(6);
  await shot('05-wizard-security');
  await page.keyboard.press('Enter'); // No SSL
  await waitStep(7);
  await shot('06-wizard-name');
  await answer(7, 'UI Postgres');
  await accept(8); // the advanced-options menu: Enter takes Done
  const row = (text) => page.locator('.sidebar .monaco-list-row', { hasText: text }).first();
  const expand = async (text, next) => {
    await row(text).click();
    await page.keyboard.press('ArrowRight');
    await row(next).waitFor({ timeout: 30_000 });
  };
  await row('UI Postgres').waitFor({ timeout: 30_000 });
  await shot('07-connection-listed');

  await expand('UI Postgres', 'public');
  await shot('08-connected-schemas');
  await expand('public', 'Tables');
  await expand('Tables', 'bench_rows');
  await expand('bench_rows', 'customer_id');
  await shot('09-table-columns');
  await row('bench_rows').click({ button: 'right' });
  await page.waitForTimeout(400);
  await shot('10-table-context-menu');
  await page.keyboard.press('Escape');
  await row('UI Postgres').click({ button: 'right' });
  await page.waitForTimeout(400);
  await shot('11-connection-context-menu');
  await page.keyboard.press('Escape');
  await row('UI Postgres').click();
  await page.keyboard.press('ArrowLeft'); // collapse

  // Scenario 2: SQL Server with the wrong password and a certificate nobody vouches for.
  await palette('DBX: Add Connection');
  // The engine pick has no step counter; wait for its rows instead.
  // Click SQL Server's row itself: ArrowDown right after the rows appear is lost before the pick
  // takes focus (the screenshot used to catch PostgreSQL still highlighted), and the Enter after
  // it then chose PostgreSQL — which is why its defaults were offered instead of SQL Server's.
  const sqlServerRow = engineRow('SQL Server');
  await sqlServerRow.waitFor({ timeout: 30_000 });
  await sqlServerRow.hover();
  await shot('20-sql-engine');
  await sqlServerRow.click();
  await answer(1, '127.0.0.1');
  await waitStep(2);
  const defaults = { port: await proposed() };
  await answer(2, '41433');
  await waitStep(3);
  defaults.database = await proposed();
  await answer(3, 'dbx');
  await waitStep(4);
  defaults.user = await proposed();
  console.log('SQL Server defaults offered:', JSON.stringify(defaults));
  if (defaults.port !== '1433' || defaults.database !== 'master' || defaults.user !== 'sa') throw new Error('engine defaults were not swapped');
  await page.keyboard.press('Enter');
  await waitStep(5);
  await page.keyboard.type('wrong-password');
  await page.keyboard.press('Enter');
  await waitStep(6);
  await shot('21-sql-security');
  await page.keyboard.press('Enter'); // encrypt, verify certificate
  await accept(7);
  await accept(8); // advanced options: Done, then the connection test asks about the certificate
  const dialog = page.locator('.monaco-dialog-box');
  await dialog.waitFor({ timeout: 60_000 });
  await shot('22-test-failed-certificate');
  await page.getByRole('button', { name: 'Trust Certificate' }).click();
  await page.waitForTimeout(500);
  await dialog.waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => /Login failed/.test(document.querySelector('.monaco-dialog-box')?.textContent ?? ''), null, { timeout: 30_000 });
  await shot('23-test-failed-auth');
  await page.getByRole('button', { name: 'Save Anyway' }).click();
  await row('(SQL Server)').waitFor({ timeout: 30_000 });
  await expand('(SQL Server)', 'Login failed');
  await shot('24-tree-error');
  await row('(SQL Server)').click({ button: 'right' });
  await page.waitForTimeout(700); // VS Code ignores clicks on a context menu that opened a moment ago
  await page.getByRole('menuitem', { name: 'Edit Connection' }).click();
  // Editing first asks what to change; Everything goes through every question.
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: 'Everything' }).first().click();
  await waitStep(1);
  await shot('25-edit-prefilled');
  for (const step of [1, 2, 3, 4]) await accept(step);
  await waitStep(5);
  await page.keyboard.type(env.DBX_MSSQL_PASSWORD);
  await page.keyboard.press('Enter');
  await waitStep(6);
  await shot('26-edit-security-keeps-trust');
  await page.keyboard.press('Enter');
  await accept(7);
  await accept(8); // advanced options: Done
  await row('(SQL Server)').click();
  await page.keyboard.press('ArrowRight');
  await row('dbo').waitFor({ timeout: 30_000 });
  await shot('27-recovered');
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure');
  process.exitCode = 1;
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const settings = join(scratch, 'user', 'User', 'settings.json');
  console.log('--- settings.json ---');
  console.log(existsSync(settings) ? readFileSync(settings, 'utf8') : '(missing)');
  const logs = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/DBX/.test(entry.name)) logs.push(full);
    }
  };
  if (existsSync(join(scratch, 'user', 'logs'))) walk(join(scratch, 'user', 'logs'));
  for (const file of logs) {
    console.log(`--- ${file.split('logs')[1]} ---`);
    console.log(readFileSync(file, 'utf8').split(/\r?\n/).slice(-30).join('\n'));
  }
}
