// Scripted checks and benchmarks the integration tests drive from the extension host. Nothing here runs unless the host asks.
import type { Grid } from '../grid/grid.ts';

export interface TestSurface {
  readonly grid: Grid | undefined;
  probe(): Record<string, unknown>;
  /** Window requests on the wire. */
  windowsInFlight(): number;
  /** A sort or filter is being switched to, or waits to be (only the table viewer has them). */
  viewPending?(): boolean;
  /** Chooses an item of the menu that is open; false when there is none like that. */
  chooseMenu?(label: string): boolean;
  togglePeek(open: boolean): void;
  countRows(): Promise<void>;
  resizeColumn(col: number, width: number): void;
  /** Switches the chart of the result on view on or off (only the results page has one) and says what it drew. */
  chartProbe?(on: boolean): Promise<Record<string, unknown>>;
  /** Types into the filter box of the results page and applies it at once. */
  find?(text: string): void;
}

const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));

const num = (args: Record<string, unknown>, name: string, fallback?: number): number => {
  const value = args[name];
  if (typeof value === 'number') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing numeric argument "${name}"`);
};

/**
 * Resolves once the grid has drawn the current state, every row in view has its data and no request is on the wire,
 * for two frames in a row; says how long the screen was waiting (frames included).
 */
async function settled(viewer: TestSurface, timeoutMs = 180_000): Promise<number> {
  const t0 = performance.now();
  let stable = 0;
  const seen = { frames: 0, noGrid: 0, undrawn: 0, loading: 0, inFlight: 0, grids: new Set<unknown>() };
  for (;;) {
    await frame();
    seen.frames++;
    const grid = viewer.grid;
    if (grid) seen.grids.add(grid);
    const state = { grid: grid !== undefined, drawn: grid?.isDrawn(), draw: grid?.drawState(), loading: grid?.hasLoadingCells(), inFlight: viewer.windowsInFlight(), view: viewer.viewPending?.() ?? false };
    if (!state.grid) seen.noGrid++;
    else if (!state.drawn) seen.undrawn++;
    if (state.loading) seen.loading++;
    if (state.inFlight !== 0 || state.view) seen.inFlight++;
    stable = state.grid && state.drawn && !state.loading && state.inFlight === 0 && !state.view ? stable + 1 : 0;
    if (stable >= 2) return performance.now() - t0;
    if (performance.now() - t0 > timeoutMs) {
      throw new Error(`rows did not load in time (frames ${seen.frames}: no grid ${seen.noGrid}, undrawn ${seen.undrawn}, loading ${seen.loading}, requests ${seen.inFlight}; ${seen.grids.size} grid(s); last ${JSON.stringify(state)})`);
    }
  }
}

const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;

async function bench(viewer: TestSurface, args: Record<string, unknown>): Promise<unknown> {
  const grid = viewer.grid;
  if (!grid) throw new Error('no table is open');
  const jumps = Array.isArray(args.jumps) ? (args.jumps as number[]) : [];
  const jumpMs: number[] = [];
  for (const row of jumps) {
    grid.scrollToRow(row);
    jumpMs.push(await settled(viewer));
  }
  // Sustained scrolling through the real scroller, the way a wheel or a dragged thumb would.
  const durationMs = num(args, 'scrollMs', 3000);
  const pxPerFrame = num(args, 'pxPerFrame', 40);
  const deltas: number[] = [];
  let blankFrames = 0;
  let previous = 0;
  const startRow = grid.topRow();
  await new Promise<void>((resolve) => {
    const started = performance.now();
    const step = (t: number) => {
      if (previous) deltas.push(t - previous);
      previous = t;
      if (grid.hasLoadingCells()) blankFrames++;
      grid.scroller.scrollTop += pxPerFrame;
      if (performance.now() - started < durationMs) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
  const total = deltas.reduce((sum, d) => sum + d, 0);
  return {
    jumpMs,
    scroll: {
      frames: deltas.length,
      fps: deltas.length / (total / 1000),
      frameP50Ms: percentile(deltas, 0.5),
      frameP95Ms: percentile(deltas, 0.95),
      frameMaxMs: Math.max(0, ...deltas),
      blankFrames,
      rowsScrolled: grid.topRow() - startRow,
    },
    after: viewer.probe(),
  };
}

/**
 * Scrolls across the columns and back through the real scroller, and says how the frames went, how much of the page was written
 * to do it, and whether what is drawn at a number of places on the way is what drawing everything again gives (a sideways
 * scroll only writes the cells of the columns that come in).
 */
async function sideways(viewer: TestSurface, args: Record<string, unknown>): Promise<unknown> {
  const grid = viewer.grid;
  if (!grid) throw new Error('no table is open');
  const scroller = grid.scroller;
  const max = scroller.scrollWidth - scroller.clientWidth;
  const pxPerFrame = num(args, 'pxPerFrame', 30);
  const shown = (el: Element): boolean => (el as HTMLElement).style.display !== 'none';
  const rows = (): HTMLElement[] => [...grid.root.querySelectorAll<HTMLElement>('.dbx-row')].filter(shown);
  const drawn = (): string =>
    rows()
      .map((row) => `${row.getAttribute('aria-rowindex')}: ${[...row.children].filter(shown).map((cell) => `${cell.getAttribute('aria-colindex')}@${(cell as HTMLElement).style.left}/${(cell as HTMLElement).style.width} ${cell.className} [${cell.textContent}]`).join(' | ')}`)
      .sort()
      .join('\n');
  // in the page the cells of a row are in the order of the columns
  const ordered = (): boolean => rows().every((row) => [...row.children].filter(shown).every((cell, i, all) => i === 0 || Number(cell.getAttribute('aria-colindex')) === Number(all[i - 1].getAttribute('aria-colindex')) + 1));

  let writes = 0;
  const observer = new MutationObserver((records) => (writes += records.length));
  observer.observe(grid.root, { subtree: true, childList: true, attributes: true, characterData: true });
  const deltas: number[] = [];
  let previous = 0;
  let direction = 1;
  let travelled = 0;
  await new Promise<void>((resolve) => {
    const step = (t: number): void => {
      if (previous) deltas.push(t - previous);
      previous = t;
      const next = Math.max(0, Math.min(max, scroller.scrollLeft + direction * pxPerFrame));
      travelled += Math.abs(next - scroller.scrollLeft);
      scroller.scrollLeft = next;
      if (next >= max) direction = -1;
      if (direction === -1 && next <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  await frame();
  await frame();
  observer.disconnect();
  writes += observer.takeRecords().length;

  let mismatches = 0;
  let unordered = 0;
  let first = '';
  const places = [0.31, 0.33, 0.29, 0.7, 1, 0.97, 0.99, 0.5, 0.02, 0, 0.04, 0.63].map((share) => Math.round(share * max));
  for (const left of places) {
    scroller.scrollLeft = left;
    await frame();
    await frame();
    const before = drawn();
    if (!ordered()) unordered++;
    grid.refreshAll();
    await frame();
    await frame();
    if (before !== drawn()) {
      mismatches++;
      first ||= `at ${left}px`;
    }
  }
  const total = deltas.reduce((sum, d) => sum + d, 0);
  return {
    width: max,
    travelled,
    rows: rows().length,
    cells: rows().reduce((sum, row) => sum + [...row.children].filter(shown).length, 0),
    writes,
    writesPer100Px: travelled > 0 ? (writes / travelled) * 100 : 0,
    fps: deltas.length / (total / 1000),
    frameP95Ms: percentile(deltas, 0.95),
    frameMaxMs: Math.max(0, ...deltas),
    places: places.length,
    mismatches,
    unordered,
    first,
  };
}

export async function runTest(viewer: TestSurface, op: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const grid = viewer.grid;
  switch (op) {
    case 'probe':
      await frame(); // let a pending draw land first
      return viewer.probe();
    case 'wait':
      return { ms: await settled(viewer), ...viewer.probe() };
    case 'goto': {
      if (!grid) throw new Error('no table is open');
      grid.setActive(num(args, 'row'), num(args, 'col', grid.activeCell()?.col ?? 0), 'center');
      return { ms: await settled(viewer), ...viewer.probe() };
    }
    case 'jump': {
      if (!grid) throw new Error('no table is open');
      grid.scrollToRow(num(args, 'row'));
      return { ms: await settled(viewer), ...viewer.probe() };
    }
    case 'key': {
      if (!grid) throw new Error('no table is open');
      const init: KeyboardEventInit = { key: String(args.key), ctrlKey: args.ctrl === true, shiftKey: args.shift === true, altKey: args.alt === true, bubbles: true, cancelable: true };
      // A menu or a panel that is open has the keyboard: the key goes to what has the focus there, not to the grid.
      const focused = document.activeElement;
      (focused instanceof HTMLElement && focused.closest('.dbx-menu, .dbx-columns') ? focused : grid.root).dispatchEvent(new KeyboardEvent('keydown', init));
      await frame();
      return viewer.probe();
    }
    case 'click': {
      const control = document.querySelector<HTMLElement>(`[data-action="${String(args.target)}"]`);
      if (!control) throw new Error(`no control "${String(args.target)}"`);
      control.click();
      await frame();
      return viewer.probe();
    }
    case 'gotoSubmit': {
      const input = document.querySelector<HTMLInputElement>('.dbx-goto input');
      if (!input || input.closest('[hidden]')) throw new Error('the go-to box is not open');
      input.value = String(args.text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { ms: await settled(viewer), ...viewer.probe() };
    }
    case 'resize':
      viewer.resizeColumn(num(args, 'col'), num(args, 'width'));
      await frame();
      return viewer.probe();
    case 'header': {
      // A click on a column's header (Shift adds to the sort), or its menu.
      const header = [...document.querySelectorAll<HTMLElement>('.dbx-hcell')].find((h) => h.querySelector('.dbx-hname')?.textContent === String(args.name));
      if (!header) throw new Error(`no header "${String(args.name)}"`);
      const rect = header.getBoundingClientRect();
      if (args.menu === true) header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 10, clientY: rect.top + 10 }));
      else header.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: args.shift === true, clientX: rect.left + 10, clientY: rect.top + 10 }));
      await frame();
      return { ms: await settled(viewer, 180_000), ...viewer.probe() };
    }
    case 'filter': {
      // Types a condition into the filter box (opened with Ctrl+F if it is not) and applies it with Enter.
      if (!document.querySelector('.dbx-filter:not([hidden])')) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      const input = document.querySelector<HTMLTextAreaElement>('.dbx-filter-input');
      if (!input) throw new Error('there is no filter box');
      input.value = String(args.text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (args.apply !== false) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await frame();
      return { ms: await settled(viewer, 180_000), ...viewer.probe() };
    }
    case 'find': {
      if (!viewer.find) throw new Error('this page has no filter box for its rows');
      viewer.find(String(args.text));
      await frame();
      return { ms: await settled(viewer, 180_000), ...viewer.probe() };
    }
    case 'menuChoose':
      if (!viewer.chooseMenu?.(String(args.label))) throw new Error(`no menu item "${String(args.label)}"`);
      await frame();
      return { ms: await settled(viewer, 180_000), ...viewer.probe() };
    case 'columnCheck': {
      const input = document.querySelector<HTMLInputElement>(`.dbx-colrow[data-col="${CSS.escape(String(args.name))}"] input`);
      if (!input) throw new Error(`the columns panel has no "${String(args.name)}"`);
      input.click();
      await frame();
      return viewer.probe();
    }
    case 'columnMove': {
      const button = document.querySelector<HTMLButtonElement>(`.dbx-colrow[data-col="${CSS.escape(String(args.name))}"] [data-control="${num(args, 'by') < 0 ? 'up' : 'down'}"]`);
      if (!button) throw new Error(`the columns panel has no "${String(args.name)}"`);
      button.click();
      await frame();
      return viewer.probe();
    }
    case 'editor': {
      // Types into the cell editor and/or presses a key in it, the way a person would.
      const editor = document.querySelector<HTMLTextAreaElement>('.dbx-editor');
      if (!editor) throw new Error('no cell is being edited');
      if (typeof args.text === 'string') {
        editor.value = args.text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (typeof args.key === 'string') editor.dispatchEvent(new KeyboardEvent('keydown', { key: args.key, shiftKey: args.shift === true, altKey: args.alt === true, bubbles: true, cancelable: true }));
      await frame();
      return viewer.probe();
    }
    case 'paste': {
      const data = new DataTransfer();
      data.setData('text/plain', String(args.text));
      // Like the browser, from the focused element up to the document.
      (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      await frame();
      return viewer.probe();
    }
    case 'chart':
      if (!viewer.chartProbe) throw new Error('this page has no chart');
      return viewer.chartProbe(args.on !== false);
    case 'peek':
      viewer.togglePeek(args.open !== false);
      await frame();
      return viewer.probe();
    case 'peekResize': {
      // Drags the value panel's top edge by `dy` pixels (negative is up), or presses `key` on it.
      const handle = document.querySelector<HTMLElement>('.dbx-peek-resize');
      if (!handle || handle.closest('[hidden]')) throw new Error('the value panel is not open');
      if (typeof args.key === 'string') {
        handle.focus();
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: args.key, bubbles: true, cancelable: true }));
      } else {
        const rect = handle.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const dy = num(args, 'dy');
        handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: x, clientY: y + dy }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: x, clientY: y + dy }));
      }
      await frame();
      return viewer.probe();
    }
    case 'count':
      await viewer.countRows();
      return viewer.probe();
    case 'bench':
      return bench(viewer, args);
    case 'sideways':
      return sideways(viewer, args);
    default:
      throw new Error(`unknown test operation "${op}"`);
  }
}
