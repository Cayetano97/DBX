// Phase 2 integration test: the table viewer inside a real VS Code, against both engines.
// Run by `npm run test:viewer` (bench/run-vscode.mjs suite=phase2). Needs the dbx-spike containers with the 10M-row
// bench_rows table and the "edge" schema (dev/sql/*-edge-cases.sql); run `npm run build -- --production` first.
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import * as vscode from 'vscode';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import type { Node } from '../explorer/model.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { cell, check, checks, clipboardWhen, closeViewers, devEnv, exact, idle, median, metrics, openViewer, round, rowCells, sleep, summary, until, View, type BenchResult, type Probe, type Target } from './support.ts';

// ---- 10M-row table ----------------------------------------------------------------------------------------------------

async function bigTable(api: ExtensionApi, t: Target): Promise<void> {
  const label = t.profile.engine;
  const started = performance.now();
  const view = await openViewer(api, t.profile.id, t.main, 'bench_rows');
  let p: Probe = await view.wait();
  metrics[`${label}: open a 10M-row table until its first rows show (ms)`] = round(performance.now() - started);
  const stamps = view.controller.timing;
  metrics[`${label}:   command to editor created (ms)`] = round(stamps.created - started);
  metrics[`${label}:   editor created to page ready (ms)`] = round(stamps.ready - stamps.created);
  metrics[`${label}:   open the table session (ms)`] = round(stamps.sessionMs);
  metrics[`${label}:   first window, query in the database (ms)`] = round(p.timing.firstQueryMs);
  metrics[`${label}:   session announced to first window in the page (ms)`] = round(p.timing.firstWindowMs);
  check(`${label}: the first rows are the ones read ahead when the session opened`, stamps.aheadHits === 1, stamps.aheadHits);
  check(`${label}: bench_rows opens with its 20 columns`, p.table === `${t.main}.bench_rows` && p.columns.length === 20 && p.columns[0] === 'id', summary(p));
  check(`${label}: first rows are rows 1, 2, 3...`, rowCells(p, 0)?.[0] === '1' && rowCells(p, 1)?.[0] === '2' && rowCells(p, 2)?.[0] === '3', p.cells.slice(0, 3));
  check(`${label}: the estimate is shown as approximate`, !p.rowCount.exact && Math.abs(p.rowCount.value - 10_000_000) < 500_000 && p.footer.rows.startsWith('~'), p.footer);
  check(`${label}: a table with a primary key has no warning`, p.banner === null, p.banner);
  check(`${label}: the grid is exposed to assistive technology`, p.a11y.grids === 1 && p.a11y.headers === 20 && p.a11y.gridcells > 0 && Number(p.a11y.rowcount) > 1_000_000 && p.a11y.colcount === '20', p.a11y);
  check(`${label}: only visible cells are in the DOM`, p.nodes < 3000 && p.domCells < 1500, { nodes: p.nodes, cells: p.domCells });
  check(`${label}: an idle viewer does not keep redrawing`, await idle(view));

  const jump = await view.goto(5_000_000);
  metrics[`${label}: first jump to row 5,000,000 (ms)`] = round(jump.ms);
  check(`${label}: jump to row 5,000,000 lands there`, jump.active?.row === 5_000_000 && rowCells(jump, 5_000_000)?.[0] === '5000001', { active: jump.active, row: rowCells(jump, 5_000_000) });
  const deep = await view.goto(9_000_000);
  metrics[`${label}: second jump to row 9,000,000 (ms)`] = round(deep.ms);
  check(`${label}: a second deep jump is right too`, rowCells(deep, 9_000_000)?.[0] === '9000001', rowCells(deep, 9_000_000));
  check(`${label}: a warm jump is fast`, deep.ms < 1500, deep.ms);
  const top = await view.key('Home', { ctrl: true });
  await view.wait();
  const home = await view.probe();
  check(`${label}: Ctrl+Home goes back to the first row`, top.active?.row === 0 && rowCells(home, 0)?.[0] === '1', summary(home));

  // The performance gate: jumps with positioning ready, then sustained scrolling, with an eye
  // on the extension host's event loop (the budget is 16 ms of blocking attributable to the extension).
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const perf = await view.bench({ jumps: [1_000_000, 2_500_000, 7_500_000, 9_900_000, 100, 6_000_000], scrollMs: 3000, pxPerFrame: 40 });
  loop.disable();
  const lagP99 = Math.max(0, loop.percentile(99) / 1e6 - 5); // the histogram includes its own 5 ms timer
  const lagMax = Math.max(0, loop.max / 1e6 - 5);
  metrics[`${label}: warm jump, rows on screen, median (ms)`] = round(median(perf.jumpMs));
  metrics[`${label}: warm jump, rows on screen, worst (ms)`] = round(Math.max(...perf.jumpMs));
  metrics[`${label}: sustained scroll, frames per second`] = round(perf.scroll.fps);
  metrics[`${label}: sustained scroll, frame time p95 (ms)`] = round(perf.scroll.frameP95Ms);
  metrics[`${label}: sustained scroll, longest frame (ms)`] = round(perf.scroll.frameMaxMs);
  metrics[`${label}: sustained scroll, frames drawn with rows still loading`] = perf.scroll.blankFrames;
  metrics[`${label}: sustained scroll, rows travelled`] = perf.scroll.rowsScrolled;
  metrics[`${label}: extension host event loop lag p99 (ms)`] = round(lagP99);
  metrics[`${label}: extension host event loop lag max (ms)`] = round(lagMax);
  check(`${label}: warm jumps put rows on screen within 250 ms (median)`, median(perf.jumpMs) <= 250, perf.jumpMs);
  check(`${label}: sustained scrolling holds 55+ fps with 95% of frames under 20 ms`, perf.scroll.fps >= 55 && perf.scroll.frameP95Ms <= 20, perf.scroll);
  check(`${label}: the extension host is never blocked for more than 16 ms (p99)`, lagP99 < 16, { p99: lagP99, max: lagMax });
  check(`${label}: the page stays under 30 MB of heap`, perf.after.heapMB === null || perf.after.heapMB < 30, perf.after.heapMB);
  await view.goto(0);

  // Selection and copy.
  await view.key('ArrowDown', { shift: true });
  const selected = (await view.key('ArrowDown', { shift: true })) as Probe;
  check(`${label}: Shift+Down extends a row selection`, selected.selected?.from === 0 && selected.selected?.to === 2 && selected.footer.position.includes('3 selected'), { selected: selected.selected, position: selected.footer.position });
  const text = await clipboardWhen(`${label} rows on the clipboard`, () => view.key('c', { ctrl: true }), (s) => s.split('\n').length === 3);
  const lines = text.split('\n').map((line) => line.split('\t'));
  check(`${label}: Ctrl+C copies the selected rows as tab-separated text`, lines.length === 3 && lines.every((l) => l.length === 20) && lines.map((l) => l[0]).join() === '1,2,3', text.slice(0, 300));
  const withHeaders = await clipboardWhen(`${label} rows with headers`, () => view.key('c', { ctrl: true, shift: true }), (s) => s.split('\n').length === 4);
  check(`${label}: Ctrl+Shift+C adds the column names`, withHeaders.startsWith('id\t'), withHeaders.slice(0, 100));
  // More rows than the page keeps in memory (64 windows of 256): every one of them has to be in what is copied. The first
  // windows used to be dropped while the last were loading, and their rows were copied empty.
  const MANY = 20_000;
  await view.goto(MANY - 1);
  const wide = (await view.key('Home', { ctrl: true, shift: true })) as Probe;
  check(`${label}: Ctrl+Shift+Home selects up to the first row`, wide.selected?.from === 0 && wide.selected?.to === MANY - 1, wide.selected);
  const many = await clipboardWhen(`${label} ${MANY} rows on the clipboard`, () => view.key('c', { ctrl: true }), (s) => s.split('\n').length === MANY);
  const wrong = many.split('\n').findIndex((line, i) => line.split('\t').length !== 20 || line.split('\t')[0] !== String(i + 1));
  check(`${label}: a copy of ${MANY} rows has every row`, wrong === -1, wrong === -1 ? undefined : { row: wrong, line: many.split('\n')[wrong].slice(0, 80) });
  await view.key('Escape');

  // The value panel follows the active cell and closes with Escape. (Enter edits a cell that can be edited, which since
  // Phase 3 includes these: Alt+Enter is the key that always shows the value.)
  await view.key('Enter', { alt: true });
  const peek = await view.until('the value panel', (q) => q.peek.open && q.peek.title.includes('id'));
  check(`${label}: Alt+Enter opens the value panel on the active cell`, peek.peek.title.includes('id') && peek.peek.body.length > 0, peek.peek);
  const closed = (await view.key('Escape')) as Probe;
  check(`${label}: Escape closes the value panel`, !closed.peek.open);

  // The exact count, then the very last row.
  const counted = performance.now();
  await view.count();
  p = await view.until('exact count', (q) => q.rowCount.exact, 120_000);
  metrics[`${label}: exact count of 10M rows (ms)`] = round(performance.now() - counted);
  check(`${label}: counting gives exactly 10,000,000`, p.rowCount.value === 10_000_000 && p.countDisabled && !p.footer.rows.startsWith('~'), summary(p));
  await view.key('End', { ctrl: true });
  await view.wait();
  p = await view.probe();
  check(`${label}: Ctrl+End reaches the last row`, p.active?.row === 9_999_999 && rowCells(p, 9_999_999)?.[0] === '10000000', { active: p.active, last: rowCells(p, 9_999_999) });
  metrics[`${label}: page heap after browsing 10M rows (MB)`] = p.heapMB ?? -1;
  await closeViewers(api);
}

// ---- edge tables ------------------------------------------------------------------------------------------------------

interface Spec {
  table: string;
  keyKind: 'primary' | 'unique' | 'none';
  rows: number;
  banner: boolean;
  badge?: string;
  first?: string[];
  only?: EngineKind;
  extra?: (view: View, p: Probe, engine: EngineKind) => Promise<void>;
}

async function edgeTable(api: ExtensionApi, t: Target, spec: Spec): Promise<void> {
  const engine = t.profile.engine;
  const label = `${engine}: edge.${spec.table}`;
  const view = await openViewer(api, t.profile.id, 'edge', spec.table);
  await view.wait().catch(() => undefined); // an empty table has nothing to wait for
  let p = await exact(view);
  const info = view.controller.snapshot().info;
  check(`${label}: key detected as ${spec.keyKind}`, info?.keyKind === spec.keyKind, info?.keyKind);
  check(`${label}: ${spec.rows.toLocaleString('en')} rows`, p.rowCount.exact && p.rowCount.value === spec.rows, summary(p));
  check(`${label}: ${spec.banner ? 'warns about the missing key' : 'no key warning'}`, (p.banner !== null) === spec.banner, p.banner);
  if (spec.badge) check(`${label}: badge ${spec.badge}`, p.title.includes(spec.badge), p.title);
  if (spec.first) check(`${label}: first row`, JSON.stringify(rowCells(p, 0)?.slice(0, spec.first.length)) === JSON.stringify(spec.first), rowCells(p, 0));
  p = await view.probe();
  check(`${label}: an idle viewer does not keep redrawing`, await idle(view), p.renders);
  if (spec.extra) await spec.extra(view, p, engine);
  await closeViewers(api);
}

/** The same tables at fractional zoom levels, where the viewport has fractional pixel sizes (the grid once oscillated there). */
async function zoomed(api: ExtensionApi, t: Target): Promise<void> {
  const settings = vscode.workspace.getConfiguration('window');
  try {
    for (const level of [1, -1, 0.5]) {
      await settings.update('zoomLevel', level, vscode.ConfigurationTarget.Global);
      await sleep(1000);
      for (const table of ['one_row', 'composite_pk', 'empty_table']) {
        const view = await openViewer(api, t.profile.id, 'edge', table);
        await view.wait();
        check(`${t.profile.engine}: at zoom level ${level} the idle viewer of ${table} does not redraw`, await idle(view));
        await closeViewers(api);
      }
    }
  } finally {
    await settings.update('zoomLevel', undefined, vscode.ConfigurationTarget.Global);
  }
}

async function checkRow(view: View, label: string, row: number, expected: string[]): Promise<void> {
  const p = await view.goto(row);
  check(label, JSON.stringify(rowCells(p, row)?.slice(0, expected.length)) === JSON.stringify(expected), { row, got: rowCells(p, row), expected });
}

const SPECS: Spec[] = [
  {
    table: 'composite_pk', keyKind: 'primary', rows: 200_000, banner: false, first: ['1', 'af', '1', 'p1af1'],
    extra: async (view, _p, engine) => {
      await checkRow(view, `${engine}: composite key, row 100,001 is the first of tenant 11`, 100_000, ['11', 'af', '1', 'p11af1']);
      await checkRow(view, `${engine}: composite key, row 123,457`, 123_456, ['13', 'ap', '1457', 'p13ap1457']);
      const typed = await view.key('g', { ctrl: true }).then(() => view.probe());
      check(`${engine}: Ctrl+G opens the go-to box`, typed.goto.open, typed.goto);
      const went = await view.gotoSubmit('150,001');
      check(`${engine}: go to "150,001" lands on row 150,000`, went.active?.row === 150_000 && rowCells(went, 150_000)?.[0] === '16', { active: went.active, row: rowCells(went, 150_000) });
      check(`${engine}: the go-to box closes after a jump`, !went.goto.open);
    },
  },
  { table: 'no_key', keyKind: 'none', rows: 50_000, banner: true, first: ['1', 'row 1'], extra: (view, _p, engine) => checkRow(view, `${engine}: keyless table, row 40,001`, 40_000, ['40001', 'row 40001']) },
  { table: 'unique_only', keyKind: 'unique', rows: 30_000, banner: false, first: ['c000001', 'label 1', '1'] },
  { table: 'gappy', keyKind: 'primary', rows: 100_000, banner: false, first: ['7', 'v1'], extra: (view, _p, engine) => checkRow(view, `${engine}: gappy key, row 50,000 is id 350,000`, 49_999, ['350000', 'v50000']) },
  {
    table: 'text_key', keyKind: 'primary', rows: 20_000, banner: false,
    extra: async (view, p, engine) => {
      const a = rowCells(p, 0)?.[0] ?? '';
      const b = rowCells(p, 1)?.[0] ?? '';
      check(`${engine}: text keys come in key order`, a.startsWith('K') && b.startsWith('K') && a < b, [a, b]);
      await view.key('End', { ctrl: true });
      await view.wait();
      const last = await view.probe();
      check(`${engine}: text key table reaches its last row`, last.active?.row === 19_999 && (rowCells(last, 19_999)?.[0] ?? '').startsWith('K'), rowCells(last, 19_999));
    },
  },
  { table: 'My Table', keyKind: 'primary', rows: 1000, banner: false, first: ['1', 'v1', '1', 'q1'] },
  { table: 'one_row', keyKind: 'primary', rows: 1, banner: false, first: ['1', 'only'] },
  {
    table: 'empty_table', keyKind: 'primary', rows: 0, banner: false,
    extra: async (view, p, engine) => check(`${engine}: an empty table says so`, p.overlay === 'empty' && (p.overlayText ?? '').includes('no rows'), { overlay: p.overlay, text: p.overlayText }),
  },
  {
    table: 'wide', keyKind: 'primary', rows: 1000, banner: false, first: ['1', '1', '2', '3'],
    extra: async (view, p, engine) => {
      check(`${engine}: 100 columns`, p.columns.length === 100 && p.a11y.colcount === '100', p.columns.length);
      check(`${engine}: only the columns in view are in the DOM`, p.domCells < 2000, p.domCells);
      await view.key('End');
      const end = await view.probe();
      check(`${engine}: End goes to the last column`, end.active?.col === 99 && end.domCells < 2000, { active: end.active, cells: end.domCells });
      // Across the 100 columns and back: only the cells of the columns that come in are written, and what is on screen is right.
      const side = await view.sideways();
      metrics[`${engine}: wide table, sideways scroll, changes to the page per 100 px`] = round(side.writesPer100Px);
      metrics[`${engine}: wide table, sideways scroll, cells on screen`] = side.cells;
      metrics[`${engine}: wide table, sideways scroll, frame p95 (ms)`] = round(side.frameP95Ms);
      check(`${engine}: after scrolling sideways, what is drawn is what drawing it all again gives`, side.mismatches === 0 && side.places >= 10 && side.width > 1000, side);
      check(`${engine}: the cells of a row stay in the order of the columns`, side.unordered === 0, side);
      // a column that comes in costs its own cells (one per row, a few changes each), not every cell on screen
      check(`${engine}: a sideways scroll writes only the columns that come in`, side.writes < (side.travelled / 100) * side.rows * 12, side);
    },
  },
  { table: 'v_composite', keyKind: 'none', rows: 1000, banner: true, badge: 'VIEW' },
  {
    table: 'types_zoo', keyKind: 'primary', rows: 4, banner: false,
    extra: async (_view, p, engine) => {
      const nulls = p.columns.filter((name) => !['id', 'rv'].includes(name)).map((name) => cell(p, 1, name));
      check(`${engine}: a row of NULLs shows NULL in every cell`, nulls.length > 10 && nulls.every((v) => v === 'NULL'), nulls);
      check(`${engine}: dates are plain`, cell(p, 0, 'd') === '2024-02-29', cell(p, 0, 'd'));
      if (engine === 'pg') {
        check('pg: booleans read true and false', cell(p, 0, 'b') === 'true' && cell(p, 2, 'b') === 'false', [cell(p, 0, 'b'), cell(p, 2, 'b')]);
        check('pg: uuid, array, enum and json come through as text', cell(p, 0, 'u') === 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' && cell(p, 0, 'arr') === '{1,2,3}' && cell(p, 0, 'mood') === 'ok' && cell(p, 0, 'j') === '{"a": 1}', [cell(p, 0, 'u'), cell(p, 0, 'arr'), cell(p, 0, 'mood'), cell(p, 0, 'j')]);
        check('pg: bytea shows its hex', (cell(p, 0, 'bytes') ?? '').toLowerCase().includes('deadbeef'), cell(p, 0, 'bytes'));
        check('pg: line breaks and tabs show as glyphs, quotes untouched', cell(p, 3, 'txt') === 'line1↵line2⇥tabbed "quoted" back\\slash \'single\'', cell(p, 3, 'txt'));
        check('pg: unicode is intact', cell(p, 3, 'vc') === 'üñíçødé 😀', cell(p, 3, 'vc'));
      } else {
        check('mssql: bit shows true and false', cell(p, 0, 'b') === 'true' && cell(p, 2, 'b') === 'false', [cell(p, 0, 'b'), cell(p, 2, 'b')]);
        check('mssql: uuid, binary and varbinary come through', cell(p, 0, 'u') === 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11' && cell(p, 0, 'bin') === '0xDEADBEEF' && cell(p, 0, 'vbin') === '0xCAFE', [cell(p, 0, 'u'), cell(p, 0, 'bin'), cell(p, 0, 'vbin')]);
        check('mssql: line breaks and tabs show as glyphs', cell(p, 3, 'vc') === 'line1↵line2⇥tab', cell(p, 3, 'vc'));
        check('mssql: unicode and quotes are intact', cell(p, 3, 'nvc') === 'üñíçødé 😀 "quoted" back\\slash \'single\'', cell(p, 3, 'nvc'));
      }
    },
  },
  {
    table: 'binary_text', keyKind: 'primary', rows: 6, banner: false,
    extra: async (view, p, engine) => {
      const XML = '<order id="7"><line sku="A1" qty="2"/><note>x</note></order>';
      const column = p.columns.indexOf('payload');
      check(`${engine}: binary holding XML as UTF-16 (with and without a byte order mark) shows the XML`, cell(p, 0, 'payload') === XML && cell(p, 1, 'payload') === XML, [cell(p, 0, 'payload'), cell(p, 1, 'payload')]);
      check(`${engine}: binary holding UTF-8 XML, a code page text and JSON show their text`, cell(p, 2, 'payload') === '<order id="7"><note>é ñ</note></order>' && cell(p, 3, 'payload') === 'Peña, camión' && cell(p, 5, 'payload') === '{"a":[1,2]}', [cell(p, 2, 'payload'), cell(p, 3, 'payload'), cell(p, 5, 'payload')]);
      check(`${engine}: binary that is not text stays hexadecimal`, (cell(p, 4, 'payload') ?? '').toLowerCase().endsWith('xdeadbeef'), cell(p, 4, 'payload'));
      await view.goto(0, column);
      await view.key('Enter');
      const opened = await view.until('the value panel from the binary cell', (q) => q.peek.open && q.peek.body.startsWith('<order id="7">\n  <line'), 20_000);
      check(`${engine}: Enter on binary text opens the value panel below instead of editing the cell as hex`, opened.peek.body === '<order id="7">\n  <line sku="A1" qty="2"/>\n  <note>x</note>\n</order>' && cell(opened, 0, 'payload') === XML && !opened.edit.editing, { body: opened.peek.body, cell: cell(opened, 0, 'payload'), edit: opened.edit });
      const startHeight = opened.peek.height;
      const lowered = await view.peekResize({ dy: 30 });
      check(`${engine}: dragging the value panel's top edge down lowers it`, lowered.peek.height < startHeight && lowered.saved.peekHeight === lowered.peek.height, { startHeight, height: lowered.peek.height, saved: lowered.saved.peekHeight });
      const raised = await view.peekResize({ dy: -60 });
      check(`${engine}: dragging it up raises it`, raised.peek.height > lowered.peek.height, { height: raised.peek.height });
      const keyed = await view.peekResize({ key: 'ArrowUp' });
      check(`${engine}: the arrow keys resize the panel when its edge has focus`, keyed.peek.height === raised.peek.height + 24, { before: raised.peek.height, after: keyed.peek.height });
      const escaped = await view.peekResize({ key: 'Escape' });
      check(`${engine}: Escape closes the value panel when its edge has focus`, !escaped.peek.open, { open: escaped.peek.open });
      await view.peek(false);
      await view.peek(true);
      const kept = await view.until('the value panel at the chosen height', (q) => q.peek.open && q.peek.height === keyed.peek.height, 10_000);
      check(`${engine}: the chosen height is remembered when the panel reopens`, kept.peek.height === keyed.peek.height && kept.saved.peekHeight === keyed.peek.height, { height: kept.peek.height, saved: kept.saved.peekHeight });
      await view.peek(false);
      await view.goto(0, column);
      await view.peek(true);
      const xml = await view.until('indented XML in the value panel', (q) => q.peek.open && q.peek.body.startsWith('<order id="7">\n  <line'), 20_000);
      check(`${engine}: the value panel indents the XML and names the encoding`, xml.peek.body === '<order id="7">\n  <line sku="A1" qty="2"/>\n  <note>x</note>\n</order>' && xml.peek.note.includes('UTF-16LE'), xml.peek);
      const copied = await clipboardWhen(`${engine} binary cell on the clipboard`, () => view.key('c', { ctrl: true }), (s) => s.length > 0);
      check(`${engine}: copying a binary cell that holds text copies the text`, copied === XML, copied);
      await view.click('peek-mode');
      const hex = await view.until('hexadecimal in the value panel', (q) => q.peek.open && /^(0x|\\x)fffe/i.test(q.peek.body), 20_000);
      check(`${engine}: Show as hex shows the hexadecimal in the grid and the panel`, /^(0x|\\x)fffe/i.test(cell(hex, 0, 'payload') ?? '') && hex.peek.note.endsWith('bytes') && JSON.stringify(hex.saved.binary) === JSON.stringify({ payload: 'hex' }), { cell: cell(hex, 0, 'payload'), note: hex.peek.note, saved: hex.saved.binary });
      await view.click('peek-mode');
      const back = await view.until('text again', (q) => q.peek.open && q.peek.body.startsWith('<order'), 20_000);
      check(`${engine}: Show as text goes back, and nothing is remembered for it`, cell(back, 0, 'payload') === XML && Object.keys(back.saved.binary ?? {}).length === 0, { cell: cell(back, 0, 'payload'), saved: back.saved.binary });
      await view.peek(false);
    },
  },
  {
    table: 'long_values', keyKind: 'primary', rows: 20, banner: false,
    extra: async (view, p, engine) => {
      const huge = cell(p, 0, 'huge') ?? '';
      check(`${engine}: a huge value is cut in the grid with an ellipsis`, huge.length === 4097 && huge.endsWith('…'), huge.length);
      const col = p.columns.indexOf('huge');
      await view.goto(0, col);
      await view.peek(true);
      const full = await view.until('the whole value in the panel', (q) => q.peek.open && q.peek.body.length === 100_001, 30_000);
      check(`${engine}: the value panel reads the whole 100,001-character value`, full.peek.body.length === 100_001 && full.peek.body.endsWith('x1'), full.peek.body.length);
      const copied = await clipboardWhen(`${engine} huge cell on the clipboard`, () => view.key('c', { ctrl: true }), (s) => s.length > 4100);
      check(`${engine}: copying the cell copies all of it`, copied.length === 100_001, copied.length);
      if (engine === 'pg') {
        await view.goto(0, p.columns.indexOf('doc'));
        const pretty = await view.until('pretty json', (q) => q.peek.open && q.peek.body.includes('\n'), 20_000);
        check('pg: json shows indented in the value panel', pretty.peek.body.startsWith('{\n  "'), pretty.peek.body.slice(0, 40));
      }
      await view.peek(false);
    },
  },
  // Materialized view columns are never NOT NULL, so even a unique index cannot vouch for a position key: read by position.
  { table: 'mv_small', keyKind: 'none', rows: 500, banner: true, badge: 'MATERIALIZED VIEW', only: 'pg', first: ['1', '1'] },
];

// ---- failures, reconnecting, refreshing --------------------------------------------------------------------------------

async function flows(api: ExtensionApi, t: Target): Promise<void> {
  const { manager } = api;
  const engine = t.profile.engine;
  const conn = t.profile.id;

  const missing = await openViewer(api, conn, 'edge', 'no_such_table');
  const failed = await missing.until('the failure overlay', (p) => p.overlay === 'failed');
  check(`${engine}: a missing table shows the error and a Retry button`, /no_such_table/.test(failed.overlayText ?? '') && /Retry/.test(failed.overlayText ?? '') && missing.controller.snapshot().failure !== undefined, failed.overlayText);
  await missing.click('overlay');
  const again = await missing.until('the failure again', (p) => p.overlay === 'failed', 20_000);
  check(`${engine}: Retry tries again and reports the failure again`, again.overlay === 'failed');
  await closeViewers(api);

  const view = await openViewer(api, conn, 'edge', 'one_row');
  await view.wait();
  await manager.disconnect(conn);
  const closed = await view.until('the closed overlay', (p) => p.overlay === 'closed');
  check(`${engine}: closing the connection tells the open viewer`, /closed/i.test(closed.overlayText ?? '') && view.controller.snapshot().closedReason !== undefined, closed.overlayText);
  await view.click('overlay');
  const back = await view.until('the table after reconnecting', (p) => p.overlay === null && p.table === 'edge.one_row' && !p.loading && rowCells(p, 0)?.[1] === 'only', 30_000);
  check(`${engine}: Reconnect opens the table again`, back.rowCount.exact && back.rowCount.value === 1, summary(back));
  await closeViewers(api);

  const grid = await openViewer(api, conn, 'edge', 'composite_pk');
  await grid.wait();
  const before = await grid.goto(123_456);
  await grid.click('refresh');
  const after = await grid.until('the table after refreshing', (p) => p.overlay === null && !p.loading && p.topRow === before.topRow && rowCells(p, 123_456) !== undefined, 30_000);
  check(`${engine}: Refresh keeps the place in the table`, after.topRow === before.topRow && after.active?.row === 123_456 && cell(after, 123_456, 'tenant') === '13', { before: before.topRow, after: summary(after) });
  await closeViewers(api);
}

// ---- tree, tabs, commands, state ---------------------------------------------------------------------------------------

async function wiring(api: ExtensionApi, t: Target): Promise<void> {
  const { explorer } = api;
  const conn = t.profile.id;
  const text = (n: Node) => String(explorer.getTreeItem(n).label);
  const root = (await explorer.getChildren()).find((n) => n.kind === 'connection' && n.conn === conn)!;
  const schemas = await explorer.getChildren(root);
  const folders = await explorer.getChildren(schemas.find((n) => text(n) === 'edge')!);
  const tables = await explorer.getChildren(folders.find((n) => text(n) === 'Tables')!);
  const pick = (name: string) => tables.find((n) => text(n) === name)!;

  const item = explorer.getTreeItem(pick('one_row'));
  const args = item.command?.arguments as [Node, { preview?: boolean }] | undefined;
  check('tree: a table item opens the viewer on click, in a preview tab', item.command?.command === 'dbx.table.open' && args?.[0] === pick('one_row') && args?.[1]?.preview === true, item.command);
  const { arguments: commandArgs, command } = item.command!;
  await vscode.commands.executeCommand(command, ...(commandArgs ?? []));
  const first = await until('the viewer of one_row', () => api.tables.find({ conn, schema: 'edge', table: 'one_row' }));
  const tab = await until('the active tab', () => vscode.window.tabGroups.activeTabGroup.activeTab);
  check('tabs: the viewer opens in a preview tab named after the table', tab.isPreview === true && tab.label === 'one_row', { label: tab.label, preview: tab.isPreview });
  await new View(first).wait();

  const emptyItem = explorer.getTreeItem(pick('empty_table')).command!;
  await vscode.commands.executeCommand(emptyItem.command, ...(emptyItem.arguments ?? []));
  await until('the preview to be replaced', () => api.tables.controllers.size === 1 && api.tables.find({ conn, schema: 'edge', table: 'empty_table' }), 15_000);
  check('tabs: the next click replaces the preview and closes the first session', api.tables.find({ conn, schema: 'edge', table: 'one_row' }) === undefined);

  await vscode.commands.executeCommand('dbx.table.open', pick('composite_pk'));
  const pinned = await until('the viewer of composite_pk', () => api.tables.find({ conn, schema: 'edge', table: 'composite_pk' }));
  check('tabs: "Open Table Data" from the menu opens a pinned tab', vscode.window.tabGroups.activeTabGroup.activeTab?.isPreview === false, vscode.window.tabGroups.activeTabGroup.activeTab?.isPreview);
  const view = new View(pinned);
  await view.wait();

  await vscode.commands.executeCommand('dbx.table.goToRow');
  const open = await view.until('the go-to box', (p) => p.goto.open, 10_000);
  check('commands: "Go to Row" opens the box in the focused viewer', open.goto.open);
  const invalid = await view.gotoSubmit('not a number');
  check('go to row: text that is not a number is flagged and the box stays open', invalid.goto.open && invalid.goto.invalid, invalid.goto);
  const went = await view.gotoSubmit('123,457');
  check('go to row: "123,457" lands on row 123,456', went.active?.row === 123_456 && !went.goto.open, summary(went));

  // The page is thrown away when its tab is hidden; position and column widths come back with it.
  await view.resize(1, 333);
  await sleep(500);
  const other = await vscode.workspace.openTextDocument({ language: 'plaintext' }); // empty, so closing it later asks nothing
  await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.One, preview: false });
  await sleep(800);
  await vscode.commands.executeCommand('dbx.table.open', pick('composite_pk')); // reveals the tab that already exists
  await until('the table tab to be active again', () => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'composite_pk', 10_000);
  const restored = await view.until('the page to come back', (p) => p.table === 'edge.composite_pk' && !p.loading && rowCells(p, 123_456) !== undefined, 30_000, true);
  check('state: the page comes back at the same row, with the same cell active', restored.active?.row === 123_456 && Math.abs(restored.topRow - went.topRow) <= 1, { before: summary(went), after: summary(restored) });
  check('state: and with the column width the user set', restored.widths[1] === 333, restored.widths.slice(0, 3));
  await closeViewers(api);
}

// ---- run --------------------------------------------------------------------------------------------------------------

export async function run(): Promise<void> {
  const out = process.env.DBX_BENCH_OUT;
  if (!out) throw new Error('DBX_BENCH_OUT is not set');
  let fatal: string | undefined;
  try {
    const extension = vscode.extensions.getExtension<ExtensionApi>('CayetanoLopez.dbx');
    if (!extension) throw new Error('extension CayetanoLopez.dbx not found');
    const api = await extension.activate();
    const env = devEnv(extension.extensionPath);
    const config = vscode.workspace.getConfiguration('dbx');
    const { store, manager } = api;

    const commands = await vscode.commands.getCommands(true);
    for (const id of ['dbx.table.open', 'dbx.table.goToRow']) check(`command registered: ${id}`, commands.includes(id));
    check('setting contributed with its default', config.get('table.maxCellChars') === 4096);

    // Every table session that is opened has to be closed again.
    const worker = (manager as unknown as { worker: WorkerClient }).worker;
    const realCall = worker.call.bind(worker);
    const sessions = { opened: 0, closed: 0 };
    worker.call = (async (type, params) => {
      if (type === 'closeSession') sessions.closed++;
      const result = await realCall(type, params);
      if (type === 'openTable') sessions.opened++;
      return result;
    }) as typeof worker.call;

    const targets: Target[] = [
      { profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, main: 'public' },
      { profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, main: 'dbo' },
    ];
    // `only=pg,flows` (bench/run-vscode.mjs) narrows the run: engines pg and mssql, sections big, edge, flows and wiring.
    const only = (process.env.DBX_BENCH_ONLY ?? '').split(',').filter(Boolean);
    const wants = (name: string) => only.length === 0 || only.includes(name);
    const engines = targets.filter((t) => wants(t.profile.engine));
    for (const t of targets) await store.add(t.profile, t.password);

    for (const t of engines) {
      if (wants('big')) await bigTable(api, t);
      if (wants('edge')) for (const spec of SPECS) if (!spec.only || spec.only === t.profile.engine) await edgeTable(api, t, spec);
      if (wants('flows')) await flows(api, t);
      if (wants('zoom') && t.profile.engine === 'pg') await zoomed(api, t);
    }
    if (wants('wiring') && engines.some((t) => t.profile.engine === 'pg')) await wiring(api, targets[0]);

    await sleep(500);
    check('every table session that was opened was closed', sessions.opened > (only.length === 0 ? 20 : 0) && sessions.opened === sessions.closed, sessions);
    worker.call = realCall;
    for (const t of targets) {
      await manager.disconnect(t.profile.id);
      await store.remove(t.profile.id);
    }
    metrics['extension host rss (MB)'] = Math.round(process.memoryUsage().rss / 1048576);
  } catch (err) {
    fatal = err instanceof Error ? err.stack : String(err);
  }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name) }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
