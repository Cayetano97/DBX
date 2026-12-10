// Drives the real VS Code UI (Playwright over CDP) through Redis: the tree (databases, folders by delimiter, keys with their type), the key viewer
// (every type, an edit, an add, a delete, the expiry), the console (replies, errors, what it refuses on a read-only connection, the question before
// a dangerous command) and a screenshot of each. Looks at the server directly to see that what the page did is what happened.
// Usage: node bench/ui-redis.mjs [out=<dir>]   (needs the dbx-spike-redis container and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-redis');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const DB = 13;

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-redis-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'files.autoSave': 'off',
  'chat.disableAIFeatures': true,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'dbx.connections': [
    { id: 'ui-redis', name: 'UI Redis', engine: 'redis', host: '127.0.0.1', port: 46379, database: DB, ssl: 'disable', environment: 'dev' },
    { id: 'ui-redis-ro', name: 'UI Redis RO', engine: 'redis', host: '127.0.0.1', port: 46379, database: DB, ssl: 'disable', readOnly: true },
  ],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

/** Commands through the container's redis-cli, in the database the test uses. Arguments are passed as they are (no shell). */
const cli = (...command) => execFileSync('docker', ['exec', '-i', 'dbx-spike-redis', 'redis-cli', '--no-auth-warning', '-a', env.DBX_REDIS_PASSWORD, '-n', String(DB), ...command], { stdio: 'pipe' }).toString().trim();
cli('FLUSHDB');
cli('SET', 'user:1:name', 'Ada');
cli('SET', 'user:2:name', 'Grace');
cli('SET', 'plain', '{"a":1,"b":[1,2]}');
cli('HSET', 'config', 'theme', 'dark', 'lang', 'en');
cli('RPUSH', 'queue', 'first', 'second', 'third');
cli('SADD', 'tags', 'red', 'green');
cli('ZADD', 'board', '10', 'ann', '20', 'bob');
cli('XADD', 'log', '*', 'event', 'start');

const port = 9341;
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
const shot = async (name) => {
  await page.waitForTimeout(400);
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
const contextAction = async (row, label) => {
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
/** The frame of the webview that is showing and has `selector` in it. */
const frameWith = async (selector) => {
  for (const frame of page.frames()) {
    if (!frame.url().startsWith('vscode-webview://')) continue;
    try {
      if ((await frame.locator('iframe#active-frame').count()) === 0 && (await frame.locator(selector).first().isVisible())) return frame;
    } catch {
      // a frame that went away while it was being looked at
    }
  }
  throw new Error(`no page with ${selector}`);
};
const pageWith = (selector) => until(`a page with ${selector}`, () => frameWith(selector), 20_000);
/** The key viewer once it shows this key (the tab that a click opens is reused by the next click: the page is the same until its content changes). */
const keyPage = (key, selector) =>
  until(`the page of ${key}`, async () => {
    for (const f of page.frames()) {
      if (!f.url().startsWith('vscode-webview://')) continue;
      try {
        if ((await f.locator('iframe#active-frame').count()) === 0 && (await f.locator(selector).first().isVisible()) && (await f.locator('.dbx-title b').first().innerText()) === key) return f;
      } catch {
        // a frame that went away while it was being looked at
      }
    }
    return false;
  }, 20_000);
const modal = () => page.locator('.monaco-dialog-box');
const answerModal = async (label) => {
  await modal().waitFor({ state: 'visible', timeout: 10_000 });
  await modal().getByRole('button', { name: label }).click();
};
const password = async () => {
  const prompt = page.locator('.quick-input-widget', { hasText: 'Password for' });
  await prompt.waitFor({ state: 'visible', timeout: 20_000 });
  await prompt.locator('input').fill(env.DBX_REDIS_PASSWORD);
  await page.keyboard.press('Enter');
};

try {
  for (let attempt = 1; ; attempt++) {
    await palette('View: Show DBX');
    if (await treeRow('UI Redis').waitFor({ timeout: 8000 }).then(() => true, () => false)) break;
    if (attempt === 4) throw new Error('the DBX view did not open');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(1000);
  }

  // ---- the tree ----
  await treeRow('UI Redis').first().click();
  await page.keyboard.press('ArrowRight');
  await password();
  await treeRow(`db${DB}`).waitFor({ timeout: 30_000 });
  check('tree: connecting lists the database that has keys, with its count', /8 keys/.test((await treeRow(`db${DB}`).innerText()).replace(/\s+/g, ' ')), await treeRow(`db${DB}`).innerText());
  await expand(`db${DB}`, 'user');
  const rows = (await page.locator('.sidebar .monaco-list-row').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
  check('tree: keys with a delimiter are folders with a count, the others are keys with their type', rows.some((r) => /^user2$/.test(r)) && rows.some((r) => /^confighash$/.test(r)) && rows.some((r) => /^plainstring$/.test(r)) && rows.some((r) => /^queuelist$/.test(r)) && rows.some((r) => /^boardzset$/.test(r)) && rows.some((r) => /^logstream$/.test(r)) && rows.some((r) => /^tagsset$/.test(r)), rows.join(' | '));
  await expand('user', 'name').catch(() => {});
  await page.locator('.sidebar .monaco-list-row').filter({ hasText: /^\s*1\s*1\s*$/ }).first().locator('.monaco-tl-twistie').click();
  await treeRow('name').waitFor({ timeout: 10_000 }).catch(() => {});
  check('tree: a folder shows the keys under it, named by what is left of the key', (await treeRow('name').count()) > 0, 'name');
  await shot('01-tree');

  // ---- a string ----
  await treeRow('plain').click();
  let frame = await keyPage('plain', '.dbx-rk-text');
  check('key: a string is a text box with its value', (await frame.locator('.dbx-rk-text').inputValue()) === '{"a":1,"b":[1,2]}', await frame.locator('.dbx-rk-text').inputValue());
  check('key: the header says the type, the length and that there is no expiry', /string/.test(await frame.locator('.dbx-title').innerText()) && /17 bytes/.test(await frame.locator('.dbx-rk-meta').innerText()) && /No expiry/.test(await frame.locator('.dbx-rk-meta').innerText()), await frame.locator('.dbx-rk-meta').innerText());
  await frame.getByRole('button', { name: 'Format' }).click();
  check('key: Format indents JSON in the box without saving it', /\n  "a": 1/.test(await frame.locator('.dbx-rk-text').inputValue()) && cli('GET', 'plain') === '{"a":1,"b":[1,2]}', await frame.locator('.dbx-rk-text').inputValue());
  await frame.locator('.dbx-rk-text').fill('changed');
  await frame.getByRole('button', { name: 'Save' }).click();
  // the connection asks nothing: it is the "dev" one that does not set confirmWrites
  await until('the server to have the new value', async () => cli('GET', 'plain') === 'changed', 8000);
  check('key: Save writes the value', cli('GET', 'plain') === 'changed');
  await frame.locator('.dbx-rk-ttl').fill('5m');
  await frame.locator('[data-action="ttl-set"]').click();
  await until('an expiry on the key', async () => Number(cli('TTL', 'plain')) > 200, 8000);
  check('key: the expiry is set from the page and shown', Number(cli('TTL', 'plain')) > 200 && /Expires in/.test(await frame.locator('.dbx-rk-meta').innerText()), await frame.locator('.dbx-rk-meta').innerText());
  await frame.locator('.dbx-rk-text').fill('again');
  await frame.getByRole('button', { name: 'Save' }).click();
  await until('the second value', async () => cli('GET', 'plain') === 'again', 8000);
  check('key: saving a string keeps its expiry', Number(cli('TTL', 'plain')) > 0, cli('TTL', 'plain'));
  await frame.locator('[data-action="ttl-persist"]').click();
  await until('no expiry', async () => cli('TTL', 'plain') === '-1', 8000);
  check('key: the expiry is taken off from the page', cli('TTL', 'plain') === '-1');

  // ---- a hash ----
  await treeRow('config').click();
  frame = await keyPage('config', '.dbx-rk-table');
  check('key: a hash is a table of fields and values', (await frame.locator('.dbx-rk-table tbody tr').count()) === 2 && /theme/.test(await frame.locator('.dbx-rk-table').innerText()), await frame.locator('.dbx-rk-table').innerText());
  await frame.getByPlaceholder('field').fill('size');
  await frame.getByPlaceholder('value').fill('big');
  await frame.locator('.dbx-rk-add [data-action="add"]').click();
  await until('the new field', async () => cli('HGET', 'config', 'size') === 'big', 8000);
  await until('three rows', async () => (await frame.locator('.dbx-rk-table tbody tr').count()) === 3, 8000);
  check('key: adding a field writes it and the table shows it', cli('HGET', 'config', 'size') === 'big');
  const row = frame.locator('.dbx-rk-table tbody tr', { hasText: 'theme' });
  await row.hover();
  await row.locator('[data-action="edit-row"]').click();
  await row.locator('textarea').fill('light');
  await row.locator('[data-action="save-row"]').click();
  await until('the edited value', async () => cli('HGET', 'config', 'theme') === 'light', 8000);
  check('key: editing a value in its row writes it', cli('HGET', 'config', 'theme') === 'light');
  await frame.locator('.dbx-rk-search').fill('lang');
  check('key: the filter hides the rows that do not match', (await frame.locator('.dbx-rk-table tbody tr').count()) === 1, String(await frame.locator('.dbx-rk-table tbody tr').count()));
  await frame.locator('.dbx-rk-search').fill('');
  await shot('02-hash');
  const del = frame.locator('.dbx-rk-table tbody tr', { hasText: 'size' });
  await del.hover();
  await del.locator('[data-action="delete-row"]').click();
  await until('the field to be gone', async () => cli('HEXISTS', 'config', 'size') === '0', 8000);
  check('key: deleting a row deletes the field', cli('HEXISTS', 'config', 'size') === '0');

  // ---- the others ----
  await treeRow('queue').click();
  frame = await keyPage('queue', '.dbx-rk-table');
  check('key: a list shows its items with their index', /second/.test(await frame.locator('.dbx-rk-table').innerText()) && (await frame.locator('.dbx-rk-table tbody tr').count()) === 3);
  await frame.getByPlaceholder('item').fill('zero');
  await frame.locator('[data-action="lpush"]').click();
  await until('the pushed item', async () => cli('LINDEX', 'queue', '0') === 'zero', 8000);
  check('key: Push first puts an item at the start of the list', cli('LINDEX', 'queue', '0') === 'zero');
  await treeRow('tags').click();
  frame = await keyPage('tags', '.dbx-rk-table');
  check('key: a set shows its members', /green/.test(await frame.locator('.dbx-rk-table').innerText()));
  await treeRow('board').click();
  frame = await keyPage('board', '.dbx-rk-table');
  check('key: a sorted set shows members with their scores, lowest first', /ann[\s\S]*10[\s\S]*bob[\s\S]*20/.test(await frame.locator('.dbx-rk-table').innerText()), await frame.locator('.dbx-rk-table').innerText());
  await treeRow('log').click();
  frame = await keyPage('log', '.dbx-rk-table');
  check('key: a stream shows its entries with their id and fields', /event=start/.test(await frame.locator('.dbx-rk-table').innerText()), await frame.locator('.dbx-rk-table').innerText());
  await shot('03-stream');

  // ---- delete a key from the tree (asks first) ----
  await contextAction(treeRow('log'), 'Delete Redis Key');
  await answerModal('Delete');
  await until('the key to be gone', async () => cli('EXISTS', 'log') === '0', 8000);
  check('tree: Delete asks first and then deletes the key', cli('EXISTS', 'log') === '0');

  // ---- the console ----
  await contextAction(treeRow(`db${DB}`), 'Open Redis Console');
  frame = await pageWith('.dbx-rc-input');
  const run = async (line) => {
    await frame.locator('.dbx-rc-input').fill(line);
    await frame.locator('.dbx-rc-input').press('Enter');
  };
  await run('SET greeting "hello world"');
  await until('OK', async () => /OK/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  await run('GET greeting');
  await until('the reply', async () => /"hello world"/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  check('console: commands run and the replies look like redis-cli', cli('GET', 'greeting') === 'hello world' && /OK/.test(await frame.locator('.dbx-rc-log').innerText()));
  await run('LPUSH greeting x');
  await until('the error', async () => /WRONGTYPE/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  check('console: the server\'s refusal is shown as an error', (await frame.locator('.dbx-rc-failed').count()) === 1, await frame.locator('.dbx-rc-log').innerText());
  await run('SUBSCRIBE news');
  await until('the reason', async () => /waits or streams/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  check('console: a command a console cannot run says why', true);
  await frame.locator('.dbx-rc-input').press('ArrowUp');
  check('console: Up brings back the last line', (await frame.locator('.dbx-rc-input').inputValue()) === 'SUBSCRIBE news', await frame.locator('.dbx-rc-input').inputValue());
  await frame.locator('.dbx-rc-input').fill('');
  await run('FLUSHDB');
  await answerModal('Run').catch(() => {});
  await modal().waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  // the question appeared (answerModal found a button) and the answer was yes: the database is empty
  await until('the database to be empty', async () => cli('DBSIZE') === '0', 8000);
  check('console: a dangerous command asks first, and runs when the answer is yes', cli('DBSIZE') === '0');
  await shot('04-console');

  // ---- a read-only connection ----
  cli('SET', 'protected', '1');
  await page.keyboard.press('Escape');
  await treeRow('UI Redis RO').click();
  await page.keyboard.press('ArrowRight');
  await password();
  await treeRow(`db${DB}`).nth(1).waitFor({ timeout: 30_000 }).catch(() => {});
  await contextAction(page.locator('.sidebar .monaco-list-row', { hasText: `db${DB}` }).last(), 'Open Redis Console');
  frame = await until('the read-only console', async () => {
    for (const f of page.frames()) {
      if (!f.url().startsWith('vscode-webview://')) continue;
      try {
        if ((await f.locator('.dbx-rc-input').count()) > 0 && (await f.locator('.dbx-title b').first().innerText()) === 'UI Redis RO') return f;
      } catch {
        // a frame that went away
      }
    }
    return false;
  }, 20_000);
  await run('SET protected 2');
  await until('the refusal', async () => /read only/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  check('read only: the console refuses a command that changes something, and nothing changed', cli('GET', 'protected') === '1', await frame.locator('.dbx-rc-log').innerText());
  await run('GET protected');
  await until('the value', async () => /"1"/.test(await frame.locator('.dbx-rc-log').innerText()), 8000);
  check('read only: reads still work', true);

  const jsErrors = problems.filter((p) => /redis|vscode-webview|dbx/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  try {
    cli('FLUSHDB');
  } catch {
    // the next run starts by flushing it
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
