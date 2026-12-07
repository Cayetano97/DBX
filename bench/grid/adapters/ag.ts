import {
  createGrid,
  InfiniteRowModelModule,
  ModuleRegistry,
  themeQuartz,
  type GridApi,
  type IDatasource,
} from 'ag-grid-community';
import type { Adapter } from '../types.ts';

ModuleRegistry.registerModules([InfiniteRowModelModule]);

let api: GridApi | undefined;
let host: HTMLElement;

export const agAdapter: Adapter = {
  name: 'AG Grid Community (infinite row model)',
  mount(el, ctx) {
    host = el;
    const { store } = ctx;
    const datasource: IDatasource = {
      getRows(params) {
        const { startRow, endRow, successCallback } = params;
        const last = Math.min(endRow, ctx.rowCount) - 1;
        void store.ensure(startRow, last).then(() => {
          const rows: Record<string, string | null>[] = [];
          for (let r = startRow; r <= last; r++) {
            const row: Record<string, string | null> = {};
            for (let c = 0; c < ctx.columns.length; c++) row[c] = store.getCell(r, c) ?? null;
            rows.push(row);
          }
          successCallback(rows, ctx.rowCount);
        });
      },
    };
    api = createGrid(el, {
      theme: themeQuartz.withParams({
        backgroundColor: '#1e1e1e',
        foregroundColor: '#cccccc',
        headerBackgroundColor: '#252526',
        fontSize: 13,
        rowHeight: ctx.rowHeight,
        headerHeight: ctx.headerHeight,
        wrapperBorder: false,
      }),
      columnDefs: ctx.columns.map((c, i) => ({ field: String(i), headerName: c.name, width: c.width })),
      rowModelType: 'infinite',
      cacheBlockSize: 256,
      maxBlocksInCache: 20,
      infiniteInitialRowCount: ctx.rowCount,
      rowHeight: ctx.rowHeight,
      headerHeight: ctx.headerHeight,
      suppressCellFocus: true,
      datasource,
    });
  },
  scroller: () => host.querySelector<HTMLElement>('.ag-grid-viewport')!,
  visibleRange: () => [api?.getFirstDisplayedRowIndex() ?? 0, api?.getLastDisplayedRowIndex() ?? 0],
  destroy: () => api?.destroy(),
};
