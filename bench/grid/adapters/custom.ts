import { Grid } from '../../../src/webview/grid/grid.ts';
import type { Adapter } from '../types.ts';

let grid: Grid | undefined;

export const customAdapter: Adapter = {
  name: 'custom (DOM, sticky layer)',
  mount(host, ctx) {
    const { store } = ctx;
    grid = new Grid(host, {
      columns: ctx.columns,
      rowCount: ctx.rowCount,
      rowHeight: ctx.rowHeight,
      headerHeight: ctx.headerHeight,
      getCell: (row, col) => store.getCell(row, col),
      onViewport: (first, last) => store.request(first, last),
    });
    store.onLoad = () => grid?.invalidate();
  },
  scroller: () => grid!.scroller,
  visibleRange: () => grid!.visibleRange(),
  destroy: () => grid?.destroy(),
};
