// Runs the grid benchmark page for each candidate in a headless Chromium (installed Edge by default) and prints a comparison.
// Usage: node bench/run-grid.mjs [grids=custom,glide,ag] [rows=10000000] [latency=25] [duration=4000] [scenarios=smooth,fast,jump,hscroll] [channel=msedge]
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const grids = (args.grids ?? 'custom,glide,ag').split(',');
const query = new URLSearchParams({
  autorun: '1',
  rows: args.rows ?? '10000000',
  latency: args.latency ?? '25',
  duration: args.duration ?? '4000',
  scenarios: args.scenarios ?? 'smooth,fast,jump,hscroll',
});
const port = 5178;

process.env.PORT = String(port);
await import('./serve.mjs');

// uncapped=1 lifts the 60 Hz frame limit so fps reflects how much work each frame costs, not just "did it hit vsync".
const flags = ['--enable-precise-memory-info', ...(args.uncapped === '1' ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : [])];
const browser = await chromium.launch({ channel: args.channel ?? 'msedge', headless: true, args: flags });
const results = {};
for (const grid of grids) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.25 });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log(`[${grid}] page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(`[${grid}] console error: ${msg.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?grid=${grid}&${query}`);
  await page.waitForFunction(() => window.__benchResult || window.__benchError, undefined, { timeout: 240_000 });
  results[grid] = await page.evaluate(() => window.__benchResult ?? { error: window.__benchError });
  await context.close();
}
await browser.close();

for (const r of Object.values(results)) {
  if (r.error) {
    console.log(`\nERROR ${r.error}`);
    continue;
  }
  console.log(`\n${r.grid}  (${r.env.userAgent.match(/(Edg|Chrome)\/[\d.]+/)?.[0]}, viewport ${r.env.viewport.join('x')}, dpr ${r.env.dpr})`);
  console.log(`  mount ${r.mountMs} ms | first rows ${r.firstRowsMs} ms | heap ${r.heapMB.before} -> ${r.heapMB.after} MB | DOM nodes ${r.domNodes.after}`);
  console.log(`  reach end: scrollHeight ${r.reach.scrollHeightPx.toLocaleString('en')} px | last visible row ${r.reach.lastVisibleRow.toLocaleString('en')} | last row rendered: ${r.reach.lastRowRendered}`);
  for (const [name, s] of Object.entries(r.scenarios)) {
    const f = s.frames;
    console.log(
      `  ${name.padEnd(8)} fps ${String(f.fps).padStart(3)} | p50 ${f.p50} p95 ${f.p95} p99 ${f.p99} max ${f.max} ms | >20ms ${f.over20}/${f.frames} | LoAF n=${s.longFrames.count} max ${s.longFrames.maxMs} blocking ${s.longFrames.blockingMs} ms | requests ${s.requests}`,
    );
  }
}

mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const file = args.uncapped === '1' ? 'grid-headless-uncapped.json' : 'grid-headless.json';
writeFileSync(new URL(`./results/${file}`, import.meta.url), JSON.stringify({ query: Object.fromEntries(query), results }, null, 2));
process.exit(0);
