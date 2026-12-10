// Drives the real VS Code UI (Playwright over CDP) through MongoDB: the tree (databases, collections with their counts, a view), the collection viewer (filter,
// sort, paging, list and table, edit keeping the types of what was not touched, insert, duplicate, delete, indexes), the console (replies, errors, what it
// refuses on a read-only connection, the question before a dangerous statement) and a screenshot of each. Looks at the server directly to see that what the
// page did is what happened.
// Usage: node bench/ui-mongo.mjs [out=<dir>]   (needs the dbx-spike-mongodb container and a built extension)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const shots = args.out ?? join(root, 'bench', 'results', 'ui-mongo');
mkdirSync(shots, { recursive: true });
const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const DB = 'dbx_ui';

import { codeExePath, killTree } from './codeExe.mjs';

const executablePath = codeExePath();
if (!executablePath) throw new Error('VS Code not found: install it, or set VSCODE_EXE (in CI, point it at a downloaded build)');
const scratch = mkdtempSync(join(tmpdir(), 'dbx-ui-mongo-'));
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
    { id: 'ui-mongo', name: 'UI Mongo', engine: 'mongodb', host: '127.0.0.1', port: 47017, user: 'dbx', authSource: 'admin', ssl: 'disable', environment: 'dev' },
    { id: 'ui-mongo-ro', name: 'UI Mongo RO', engine: 'mongodb', host: '127.0.0.1', port: 47017, user: 'dbx', authSource: 'admin', ssl: 'disable', readOnly: true, database: DB },
  ],
};
const saveSettings = () => writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
saveSettings();

/** A script in the container's mongosh, in the database the test uses; what it prints comes back. */
const sh = (js) => execFileSync('docker', ['exec', '-i', 'dbx-spike-mongodb', 'mongosh', '--quiet', '-u', 'dbx', '-p', env.DBX_MONGO_PASSWORD, '--authenticationDatabase', 'admin', DB, '--eval', js], { stdio: 'pipe' }).toString().trim();
sh('db.dropDatabase()');
sh(`
  const people = [];
  for (let i = 1; i <= 120; i++) people.push({ name: 'Person ' + i, age: i, tags: ['a', 'b'], big: NumberLong(9000000000 + i), score: Double(i % 2 ? 1.5 : 2), created: ISODate('2024-01-01T00:00:00Z') });
  db.people.insertMany(people);
  db.tiny.insertMany([{ k: 1 }, { k: 2 }, { k: 3 }]);
  db.createCollection('adults', { viewOn: 'people', pipeline: [{ $match: { age: { $gte: 18 } } }] });
`);
/** One value of the server as Extended JSON text. */
const val = (js) => sh(`print(EJSON.stringify(${js}, { relaxed: false }))`);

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
  await prompt.locator('input').fill(env.DBX_MONGO_PASSWORD);
  await page.keyboard.press('Enter');
};

try {
  for (let attempt = 1; ; attempt++) {
    await palette('View: Show DBX');
    if (await treeRow('UI Mongo').waitFor({ timeout: 30_000 }).then(() => true, () => false)) break;
    if (attempt === 4) throw new Error('the DBX view did not open');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(1000);
  }

  // ---- the tree ----
  await treeRow('UI Mongo').first().click();
  await page.keyboard.press('ArrowRight');
  await password();
  await treeRow(DB).waitFor({ timeout: 30_000 });
  check('tree: connecting lists the databases', (await treeRow(DB).count()) > 0);
  await expand(DB, 'people');
  const rows = (await page.locator('.sidebar .monaco-list-row').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
  check('tree: a database lists its collections with their counts and says which is a view', rows.some((r) => /^people\s*120$/.test(r)) && rows.some((r) => /^tiny\s*3$/.test(r)) && rows.some((r) => /^adults\s*view$/.test(r)), rows.join(' | '));
  await shot('01-tree');

  // ---- the collection viewer ----
  await treeRow('people').click();
  let frame = await keyPage(`${DB}.people`, '.dbx-mg-doc');
  await until('the first page', async () => (await frame.locator('.dbx-mg-doc').count()) === 50, 10_000);
  check('viewer: opens on the first page of documents (50)', (await frame.locator('.dbx-mg-doc').count()) === 50, String(await frame.locator('.dbx-mg-doc').count()));
  await until('the count', async () => /of ~?120/.test(await frame.locator('.dbx-mg-range').innerText()), 10_000);
  check('viewer: the range and the total are shown (an estimate says so)', /1–50 of ~120/.test(await frame.locator('.dbx-mg-range').innerText()), await frame.locator('.dbx-mg-range').innerText());
  const first = await frame.locator('.dbx-mg-pre').first().innerText();
  check('viewer: a document is shown with the types written as a shell would', /_id: ObjectId\("[0-9a-f]{24}"\)/.test(first) && /big: NumberLong\("9000000001"\)/.test(first) && /created: ISODate\("2024-01-01T00:00:00.000Z"\)/.test(first) && /score: 1\.5/.test(first) && /score: Double\(2\)/.test(await frame.locator('.dbx-mg-pre').nth(1).innerText()), first);
  await frame.locator('[data-action="next"]').click();
  await until('the second page', async () => /51–100/.test(await frame.locator('.dbx-mg-range').innerText()), 10_000);
  check('viewer: Next shows the next page', /51–100/.test(await frame.locator('.dbx-mg-range').innerText()), await frame.locator('.dbx-mg-range').innerText());
  await frame.locator('[data-action="prev"]').click();
  await until('the first page again', async () => /1–50/.test(await frame.locator('.dbx-mg-range').innerText()), 10_000);

  // filter and sort
  await frame.locator('.dbx-mg-filter').fill('{ age: { $gte: 118 } }');
  await frame.locator('.dbx-mg-sort').fill('{ age: -1 }');
  await frame.locator('.dbx-mg-filter').press('Enter');
  await until('three documents', async () => (await frame.locator('.dbx-mg-doc').count()) === 3, 10_000);
  const ids = await frame.locator('.dbx-mg-pre').allInnerTexts();
  await until('exact count', async () => /1–3 of 3$/.test(await frame.locator('.dbx-mg-range').innerText()), 10_000);
  check('viewer: the filter and the sort apply, the count is exact', ids.length === 3 && /age: 120/.test(ids[0]) && /age: 118/.test(ids[2]), await frame.locator('.dbx-mg-range').innerText());
  await frame.locator('.dbx-mg-projection').fill('{ name: 1, _id: 0 }');
  await frame.locator('.dbx-mg-filter').press('Enter');
  await until('a projected document', async () => !/age:/.test(await frame.locator('.dbx-mg-pre').first().innerText()), 10_000);
  check('viewer: the projection leaves out the other fields', /name: "Person 120"/.test(await frame.locator('.dbx-mg-pre').first().innerText()));
  await frame.locator('.dbx-mg-projection').fill('');
  await frame.locator('.dbx-mg-filter').fill('{ age: ');
  await frame.locator('.dbx-mg-filter').press('Enter');
  await until('the error', async () => /Filter:/.test(await frame.locator('.dbx-rk-notice').innerText()), 30_000);
  check('viewer: a filter that does not parse says where, and keeps the page', /line 1/.test(await frame.locator('.dbx-rk-notice').innerText()) && (await frame.locator('.dbx-rk-notice[role="alert"]').count()) === 1, await frame.locator('.dbx-rk-notice').innerText());
  await frame.locator('.dbx-mg-filter').fill('{ age: { $gte: 118 } }');
  await frame.locator('.dbx-mg-filter').press('Enter');
  await until('the three again', async () => (await frame.locator('.dbx-mg-doc').count()) === 3, 10_000);

  // table view
  await frame.locator('[data-action="view"]').click();
  await until('a table', async () => (await frame.locator('.dbx-mg-table tbody tr').count()) === 3, 5000);
  const header = await frame.locator('.dbx-mg-table thead').innerText();
  check('viewer: the table view shows one row for each document with the fields as columns', /_id/.test(header) && /name/.test(header) && /age/.test(header) && /big/.test(header), header);
  await frame.locator('.dbx-mg-table tbody tr').first().click();
  await until('the row to open', async () => (await frame.locator('.dbx-mg-detail .dbx-mg-doc').count()) === 1, 5000);
  check('viewer: a row opens to the whole document', /age: 120/.test(await frame.locator('.dbx-mg-detail .dbx-mg-pre').innerText()));
  await shot('02-table');
  await frame.locator('[data-action="view"]').click();
  await until('the list', async () => (await frame.locator('.dbx-mg-doc').count()) === 3, 5000);

  // edit: only what was touched is written, the types of the rest are kept
  const target = frame.locator('.dbx-mg-doc').first();
  await target.hover();
  await target.locator('[data-action="edit-doc"]').click();
  const area = target.locator('textarea');
  const text = await area.inputValue();
  await area.fill(text.replace('name: "Person 120"', 'name: "Edited"').replace('tags: ["a", "b"]', 'tags: ["a", "b", "c"]'));
  await area.press('Control+Enter');
  await until('the edit in the server', async () => /Edited/.test(val('db.people.findOne({ age: 120 }, { name: 1, _id: 0 })')), 30_000);
  const stored = JSON.parse(val('db.people.aggregate([{ $match: { age: 120 } }, { $project: { _id: 0, name: 1, tags: 1, s: { $type: "$score" }, b: { $type: "$big" }, c: { $type: "$created" }, a: { $type: "$age" } } }]).toArray()[0]'));
  check('edit: the changed fields were written and the types of the others kept (Long, Double, date)', stored.name === 'Edited' && stored.tags.length === 3 && stored.b === 'long' && stored.s === 'double' && stored.c === 'date' && stored.a === 'int', JSON.stringify(stored));
  await until('the page to show it', async () => /Edited/.test(await frame.locator('.dbx-mg-pre').first().innerText()), 30_000);
  const again = frame.locator('.dbx-mg-doc').first();
  await again.hover();
  await again.locator('[data-action="edit-doc"]').click();
  await again.locator('textarea').fill((await again.locator('textarea').inputValue()).replace(/_id: ObjectId\("[0-9a-f]{24}"\)/, '_id: ObjectId("000000000000000000000001")'));
  await again.locator('[data-action="save-doc"]').click();
  await until('the _id refusal', async () => /_id of a document cannot be changed/.test(await frame.locator('.dbx-rk-notice').innerText()), 30_000);
  check('edit: the _id cannot be changed', JSON.parse(val('db.people.findOne({ age: 120 })')).name === 'Edited');
  await again.locator('[data-action="cancel-doc"]').click();

  // insert
  const count500 = () => Number(sh('print(db.people.countDocuments({ age: 500 }))'));
  await frame.locator('[data-action="insert"]').click();
  await frame.locator('.dbx-mg-insert textarea').fill('{ name: "Inserted", age: 500, when: ISODate("2025-02-03") }');
  await frame.locator('[data-action="insert-submit"]').click();
  await until('the insert in the server', async () => count500() === 1, 30_000);
  check('insert: a document written in the form is inserted with its types', JSON.parse(val('db.people.findOne({ age: 500 })')).when.$date !== undefined);
  // duplicate
  await frame.locator('.dbx-mg-filter').fill('{ age: 500 }');
  await frame.locator('.dbx-mg-filter').press('Enter');
  await until('the inserted one', async () => (await frame.locator('.dbx-mg-doc').count()) === 1, 30_000);
  const one = frame.locator('.dbx-mg-doc').first();
  await one.hover();
  await one.locator('[data-action="duplicate-doc"]').click();
  await until('two copies', async () => count500() === 2, 30_000);
  check('duplicate: a copy is inserted with a new _id', Number(sh('print(db.people.distinct("_id", { age: 500 }).length)')) === 2);
  await until('two on the page', async () => (await frame.locator('.dbx-mg-doc').count()) === 2, 30_000);
  // delete (asks first)
  const victim = frame.locator('.dbx-mg-doc').first();
  await victim.hover();
  await victim.locator('[data-action="delete-doc"]').click();
  await answerModal('Delete');
  await until('one left', async () => count500() === 1, 30_000);
  check('delete: asks first and then deletes the document', count500() === 1);
  await shot('03-edit');

  // indexes
  await frame.locator('[data-action="indexes"]').click();
  await until('the _id index', async () => /_id_/.test(await frame.locator('.dbx-mg-indexes').innerText()), 30_000);
  await frame.locator('.dbx-mg-keys').fill('{ name: 1 }');
  await frame.locator('.dbx-mg-options').fill('{ name: "by_name" }');
  await frame.locator('[data-action="create-index"]').click();
  await until('the new index', async () => /by_name/.test(await frame.locator('.dbx-mg-indexes').innerText()), 30_000);
  check('indexes: the list shows them and an index can be created', /by_name/.test(sh('print(db.people.getIndexes().map(i => i.name).join())')), sh('print(db.people.getIndexes().map(i => i.name).join())'));
  const idxRow = frame.locator('.dbx-mg-indexes tbody tr', { hasText: 'by_name' });
  await idxRow.hover();
  await idxRow.locator('[data-action="drop-index"]').click();
  await answerModal('Delete');
  await until('the index to be gone', async () => !/by_name/.test(await frame.locator('.dbx-mg-indexes').innerText()), 30_000);
  check('indexes: dropping one asks first and drops it', !/by_name/.test(sh('print(db.people.getIndexes().map(i => i.name).join())')));
  await shot('04-indexes');

  // a view is read only
  await page.locator('.sidebar .monaco-list-row', { hasText: 'adults' }).first().click();
  frame = await keyPage(`${DB}.adults`, '.dbx-mg-doc');
  check('viewer: a view shows its documents and offers no editing', (await frame.locator('.dbx-mg-doc').count()) > 0 && (await frame.locator('[data-action="edit-doc"]').count()) === 0 && (await frame.locator('[data-action="insert"]').isHidden()));

  // ---- the console ----
  await contextAction(treeRow(DB), 'Open MongoDB Console');
  frame = await pageWith('.dbx-rc-input');
  const run = async (line) => {
    await frame.locator('.dbx-rc-input').fill(line);
    await frame.locator('.dbx-rc-input').press('Enter');
  };
  check('console: the title says the server and the database', new RegExp(`MongoDB 7.*${DB}`).test(await frame.locator('.dbx-title').innerText()), await frame.locator('.dbx-title').innerText());
  await run('db.tiny.countDocuments({})');
  await until('the count', async () => /(^|\n)3\s*(\n|$)/.test(await frame.locator('.dbx-rc-log').innerText()), 30_000);
  await run('db.tiny.find({ k: { $gte: 2 } }, { _id: 0 }).sort({ k: -1 })');
  await until('the documents', async () => /k: 3/.test(await frame.locator('.dbx-rc-log').innerText()), 30_000);
  check('console: statements run and the replies look like a shell reply', /k: 3[\s\S]*k: 2/.test(await frame.locator('.dbx-rc-log').innerText()), await frame.locator('.dbx-rc-log').innerText());
  await run('db.tiny.find({ k: })');
  await until('the parse error', async () => (await frame.locator('.dbx-rc-failed').count()) === 1, 30_000);
  check('console: a statement that does not parse says where', /line 1/.test(await frame.locator('.dbx-rc-failed').innerText()), await frame.locator('.dbx-rc-failed').innerText());
  await run('db.tiny.mapReduce()');
  await until('the reason', async () => (await frame.locator('.dbx-rc-failed').count()) === 2, 30_000);
  check('console: what a console cannot run says why', /not supported/.test(await frame.locator('.dbx-rc-failed').last().innerText()), await frame.locator('.dbx-rc-failed').last().innerText());
  await run('use dbx_ui_other');
  await until('the label', async () => /dbx_ui_other/.test(await frame.locator('.dbx-title').innerText()), 30_000);
  check('console: use changes the database and the title says so', /dbx_ui_other/.test(await frame.locator('.dbx-title').innerText()));
  await run('use dbx_ui');
  await until('back', async () => /· dbx_ui\s*(dev)?\s*$/.test(await frame.locator('.dbx-title').innerText()), 30_000);
  await run('db.tiny.deleteMany({})');
  await answerModal('Run');
  await until('the collection to be empty', async () => Number(sh('print(db.tiny.countDocuments({}))')) === 0, 30_000);
  check('console: a statement that can lose data asks first, and runs when the answer is yes', Number(sh('print(db.tiny.countDocuments({}))')) === 0);
  await frame.locator('.dbx-rc-input').press('ArrowUp');
  check('console: Up brings back the last statement', (await frame.locator('.dbx-rc-input').inputValue()) === 'db.tiny.deleteMany({})', await frame.locator('.dbx-rc-input').inputValue());
  await shot('05-console');

  // ---- a read-only connection ----
  await page.keyboard.press('Escape');
  await treeRow('UI Mongo RO').click();
  await page.keyboard.press('ArrowRight');
  await password();
  await page.locator('.sidebar .monaco-list-row', { hasText: DB }).nth(1).waitFor({ timeout: 30_000 }).catch(() => {});
  await contextAction(page.locator('.sidebar .monaco-list-row', { hasText: DB }).last(), 'Open MongoDB Console');
  frame = await until('the read-only console', async () => {
    for (const f of page.frames()) {
      if (!f.url().startsWith('vscode-webview://')) continue;
      try {
        if ((await f.locator('.dbx-rc-input').count()) > 0 && (await f.locator('.dbx-title b').first().innerText()) === 'UI Mongo RO') return f;
      } catch {
        // a frame that went away
      }
    }
    return false;
  }, 20_000);
  await run('db.people.deleteMany({})');
  await until('the refusal', async () => /read only/.test(await frame.locator('.dbx-rc-log').innerText()), 30_000);
  check('read only: the console refuses a statement that changes something, and nothing changed', Number(sh('print(db.people.countDocuments({}))')) >= 120, await frame.locator('.dbx-rc-log').innerText());
  await run('db.people.countDocuments({ age: 5 })');
  await until('the count', async () => /(^|\n)1\s*(\n|$)/.test(await frame.locator('.dbx-rc-log').innerText()), 30_000);
  check('read only: reads still work', true);
  await page.locator('.sidebar .monaco-list-row', { hasText: DB }).last().click();
  await page.keyboard.press('ArrowRight');
  await until('the collections of the second connection', async () => (await page.locator('.sidebar .monaco-list-row', { hasText: 'people' }).count()) === 2, 20_000);
  await page.locator('.sidebar .monaco-list-row', { hasText: 'people' }).last().click();
  frame = await until('the read-only collection', async () => {
    for (const f of page.frames()) {
      if (!f.url().startsWith('vscode-webview://')) continue;
      try {
        if ((await f.locator('.dbx-mg-doc').count()) > 0 && /read only/.test(await f.locator('.dbx-title').innerText())) return f;
      } catch {
        // a frame that went away
      }
    }
    return false;
  }, 20_000);
  check('read only: the viewer offers no insert, edit, duplicate or delete', (await frame.locator('[data-action="edit-doc"]').count()) === 0 && (await frame.locator('[data-action="delete-doc"]').count()) === 0 && (await frame.locator('[data-action="insert"]').isHidden()));

  const jsErrors = problems.filter((p) => /mongo|vscode-webview|dbx/i.test(p) && !/Failed to load resource|DevTools/.test(p));
  check('no script errors in the window', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.log('FAILED:', err.message);
  await shot('zz-failure').catch(() => {});
  process.exitCode = 1;
} finally {
  closeApp();
  try {
    sh('db.dropDatabase()');
  } catch {
    // the next run starts by dropping it
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const failed = Object.entries(results).filter(([, ok]) => !ok);
  console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exitCode = 1;
  if (existsSync(join(scratch, 'user', 'logs'))) console.log(`logs: ${join(scratch, 'user', 'logs')}`);
}
