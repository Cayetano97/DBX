// Draws the README screenshots from a demo SQLite database: no server, no Docker.
// Usage: node bench/make-screenshots.mjs [out=<dir>] [keep=1]
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
const out = args.out ?? join(root, 'docs', 'screenshots');
mkdirSync(out, { recursive: true });

const codeCmd = execFileSync('where', ['code']).toString().split(/\r?\n/)[0].trim();
const executablePath = process.env.VSCODE_EXE ?? join(dirname(dirname(codeCmd)), 'Code.exe');

// ---- the demo database ----------------------------------------------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'dbx-shots-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
const dbFile = join(scratch, 'shop.db');
const db = new DatabaseSync(dbFile);
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE customers (
    id integer PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
    city text NOT NULL, created_at text NOT NULL
  );
  CREATE TABLE products (
    id integer PRIMARY KEY, name text NOT NULL, category text NOT NULL,
    price real NOT NULL, stock integer NOT NULL DEFAULT 0
  );
  CREATE TABLE orders (
    id integer PRIMARY KEY, customer_id integer NOT NULL REFERENCES customers(id),
    ordered_at text NOT NULL, status text NOT NULL, total real NOT NULL
  );
  CREATE TABLE order_items (
    order_id integer NOT NULL REFERENCES orders(id),
    product_id integer NOT NULL REFERENCES products(id),
    quantity integer NOT NULL, unit_price real NOT NULL,
    PRIMARY KEY (order_id, product_id)
  );
  CREATE VIEW order_totals AS
    SELECT o.id, c.name AS customer, o.ordered_at, o.status,
           count(i.product_id) AS lines, sum(i.quantity * i.unit_price) AS total
    FROM orders o JOIN customers c ON c.id = o.customer_id
    LEFT JOIN order_items i ON i.order_id = o.id
    GROUP BY o.id;
`);
const cities = ['Madrid', 'Barcelona', 'Valencia', 'Sevilla', 'Bilbao', 'Malaga', 'Zaragoza', 'Murcia'];
const first = ['Ana', 'Luis', 'Marta', 'Jorge', 'Elena', 'Pablo', 'Sofia', 'Hugo', 'Lucia', 'Diego', 'Carmen', 'Raul'];
const last = ['Garcia', 'Martinez', 'Lopez', 'Sanchez', 'Perez', 'Gomez', 'Fernandez', 'Ruiz', 'Diaz', 'Moreno'];
const insC = db.prepare('INSERT INTO customers VALUES (?, ?, ?, ?, ?)');
for (let i = 1; i <= 60; i++) {
  const name = `${first[(i * 7) % first.length]} ${last[(i * 3) % last.length]}`;
  insC.run(i, name, `${name.toLowerCase().replace(' ', '.')}${i}@example.com`, cities[i % cities.length], `2025-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`);
}
const cats = ['Hardware', 'Software', 'Accessories', 'Audio', 'Storage'];
const insP = db.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?)');
for (let i = 1; i <= 40; i++) insP.run(i, `${cats[i % cats.length]} ${i}`, cats[i % cats.length], 5 + ((i * 37) % 400) + 0.99, (i * 13) % 250);
const insO = db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?)');
const insI = db.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?)');
const statuses = ['paid', 'paid', 'paid', 'shipped', 'pending', 'refunded'];
for (let i = 1; i <= 180; i++) {
  const cust = ((i * 11) % 60) + 1;
  const day = `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
  const items = [];
  let total = 0;
  for (let k = 0; k < 1 + (i % 4); k++) {
    const prod = ((i * 5 + k * 3) % 40) + 1;
    const qty = 1 + ((i + k) % 5);
    const price = 5 + ((prod * 37) % 400) + 0.99;
    items.push([i, prod, qty, price]);
    total += qty * price;
  }
  insO.run(i, cust, day, statuses[i % statuses.length], Math.round(total * 100) / 100);
  for (const item of items) insI.run(...item);
}
db.close();

// ---- VS Code --------------------------------------------------------------------------------------------------------------------
mkdirSync(join(scratch, 'user', 'User'), { recursive: true });
const settingsFile = join(scratch, 'user', 'User', 'settings.json');
const settings = {
  'window.dialogStyle': 'custom',
  'window.zoomLevel': 1,
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.tips.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'chat.disableAIFeatures': true,
  'editor.minimap.enabled': false,
  'editor.quickSuggestions': false,
  'dbx.sql.intellisense.enabled': false,
  'files.autoSave': 'off',
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  'dbx.connections': [{ id: 'demo', name: 'Demo Shop', engine: 'sqlite', database: dbFile }],
};
writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

const port = 9349;
const child = spawn(executablePath, [
  workspace,
  `--extensionDevelopmentPath=${root}`,
  `--user-data-dir=${join(scratch, 'user')}`,
  `--extensions-dir=${join(scratch, 'ext')}`,
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  `--remote-debugging-port=${port}`,
], { stdio: 'ignore' });
const closeApp = () => spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });

let browser;
for (let i = 0; i < 60 && !browser; i++) {
  try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); }
  catch { await new Promise((r) => setTimeout(r, 500)); }
}
if (!browser) { closeApp(); throw new Error('could not attach to VS Code'); }
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench'));
  if (!page) await new Promise((r) => setTimeout(r, 500));
}
if (!page) { closeApp(); throw new Error('workbench window not found'); }
await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(1500);

const shot = async (name) => {
  await page.waitForTimeout(600);
  const notes = (await page.locator('.notification-toast').allInnerTexts().catch(() => [])).map((t) => t.replace(/\s+/g, ' ').slice(0, 100));
  if (notes.length) console.log(`NOTIFICATIONS before ${name}:`, JSON.stringify(notes));
  await page.screenshot({ path: join(out, `${name}.png`), timeout: 15_000 });
  console.log(`screenshot ${name}`);
};
const palette = async (command) => {
  for (let attempt = 1; ; attempt++) {
    await page.keyboard.press('Control+Shift+P');
    const open = await page.waitForSelector('.quick-input-widget', { state: 'visible', timeout: 3000 }).then(() => true, () => false);
    if (open) break;
    if (attempt === 3) throw new Error('could not open the command palette');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  await page.keyboard.type(command);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
};
const treeRow = (text) => page.locator('.sidebar .monaco-list-row', { hasText: text }).first();
const until = async (what, fn, timeoutMs = 20_000) => {
  const started = Date.now();
  for (;;) {
    const value = await fn().catch(() => false);
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + what);
    await page.waitForTimeout(100);
  }
};
/** The frame of the webview that is showing and has `selector` in it. */
const frameWith = async (selector) => until('a page with ' + selector, async () => {
  for (const frame of page.frames()) {
    if (!frame.url().startsWith('vscode-webview://')) continue;
    try {
      if ((await frame.locator('iframe#active-frame').count()) === 0 && (await frame.locator(selector).first().isVisible())) return frame;
    } catch {
      // a frame that went away while it was being looked at
    }
  }
  return false;
}, 30_000);
const frameText = async (frame, n = 400) => (await frame.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, n);
const contextAction = async (row, label, optional = false) => {
  const menu = page.locator('.monaco-menu >> visible=true');
  for (let attempt = 1; ; attempt++) {
    await row.click({ button: 'right' });
    if (await menu.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) break;
    if (attempt === 4) throw new Error('the context menu did not open');
    await page.keyboard.press('Escape');
  }
  const item = menu.locator('.action-item', { hasText: label }).first();
  if ((await item.count()) === 0) {
    await page.keyboard.press('Escape');
    if (optional) return false;
    throw new Error('the menu has no "' + label + '"');
  }
  await item.hover();
  await until(`the "${label}" entry to be the menu's choice`, async () => ((await item.getAttribute('class')) ?? '').includes('focused'), 3000);
  await page.keyboard.press('Enter');
  return true;
};

try {
  await palette('View: Show DBX');
  await treeRow('Demo Shop').waitFor({ timeout: 30_000 });
  await treeRow('Demo Shop').click();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(2500);
  const expandRow = async (text) => {
    const row = treeRow(text);
    await row.waitFor({ timeout: 20_000 });
    await row.click();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(2500);
  };
  await expandRow('main');
  await expandRow('Tables');

  // ---- 1. the table viewer ----------------------------------------------------------------------------------------------------
  await treeRow('orders').click();
  const tableViewer = await frameWith('[aria-label="Table actions"]');
  await page.waitForTimeout(1500);
  console.log('TABLE:', await frameText(tableViewer));
  await shot('table');

  // ---- 2. the SQL editor and its results ---------------------------------------------------------------------------------------
  await contextAction(treeRow('orders'), 'New Query');
  await page.waitForTimeout(1500);
  await page.locator('.editor-instance .view-lines').first().click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type(`SELECT c.city,
       count(DISTINCT o.id)                    AS orders,
       round(sum(i.quantity * i.unit_price), 2) AS revenue
FROM customers c
JOIN orders o      ON o.customer_id = c.id
JOIN order_items i ON i.order_id = o.id
GROUP BY c.city
ORDER BY revenue DESC
LIMIT 12;`, { delay: 2 });
  console.log('SQL TEXT:', JSON.stringify(await page.locator('.editor-instance .view-lines').first().innerText()));
  await page.keyboard.press('Control+Enter');
  const results = await frameWith('[aria-label="Query results"]');
  await page.waitForTimeout(3000);
  console.log('RESULTS:', await frameText(results));
  await shot('sql');

  // ---- 3. the ER diagram -------------------------------------------------------------------------------------------------------
  if (await page.locator('.part.panel').isVisible().catch(() => false)) {
    await palette('View: Toggle Panel');
    await page.waitForTimeout(1000);
  }
  const erFromMain = await contextAction(treeRow('main'), 'Show ER Diagram', true);
  if (!erFromMain) await contextAction(treeRow('orders'), 'Show ER Diagram');
  console.log('ER opened from', erFromMain ? 'main' : 'orders');
  await page.waitForTimeout(5000);
  console.log('TABS:', JSON.stringify(await page.locator('.tabs-container .tab').allInnerTexts()));
  for (const frame of page.frames()) {
    if (!frame.url().startsWith('vscode-webview://')) continue;
    console.log('ER FRAME:', (await frameText(frame, 500).catch(() => '')).slice(0, 500));
  }
  await shot('er');

  // ---- 4. the settings ---------------------------------------------------------------------------------------------------------
  await palette('Preferences: Open Settings (UI)');
  await page.waitForTimeout(2500);
  await page.keyboard.type('@ext:CayetanoLopez.dbx', { delay: 10 });
  await page.waitForTimeout(2000);
  await page.locator('.settings-editor .setting-item').first().click({ position: { x: 20, y: 12 } });
  let landed = false;
  for (let i = 0; i < 15 && !landed; i++) {
    const row = page.locator('.settings-editor .setting-item', { hasText: 'Theme Mode' }).first();
    const box = (await row.count()) ? await row.boundingBox() : null;
    if (box && box.y > 80 && box.y < 780) { landed = true; break; }
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(500);
  }
  console.log('THEME VISIBLE:', landed);
  await page.waitForTimeout(1200);
  console.log('SETTINGS:', (await page.locator('.settings-editor').innerText()).replace(/\s+/g, ' ').slice(0, 900));
  await page.locator('.settings-editor').click({ position: { x: 700, y: 60 } });
  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('.quick-input-widget', { state: 'visible', timeout: 3000 }).catch(() => {});
  if (!(await page.locator('.quick-input-widget').isVisible().catch(() => false))) {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+P');
    await page.waitForSelector('.quick-input-widget', { state: 'visible' });
  }
  await page.keyboard.type('DBX: Select Color Theme');
  await page.waitForTimeout(800);
  console.log('PALETTE MATCHES:', JSON.stringify((await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()).slice(0, 5)));
  for (let i = 0; i < 5; i++) {
    const focused = await page.locator('.quick-input-list .monaco-list-row.focused').innerText();
    if (/Select Color Theme/.test(focused) && !/Mode/.test(focused)) break;
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(200);
  }
  console.log('CHOSEN:', await page.locator('.quick-input-list .monaco-list-row.focused').innerText());
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1800);
  console.log('THEME PICKER:', JSON.stringify(await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()));
  await shot('settings');
} finally {
  if (!args.keep) closeApp(); else console.log('keep=1: window left open');
}