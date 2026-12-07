import '@glideapps/glide-data-grid/dist/index.css';
import {
  DataEditor,
  GridCellKind,
  type DataEditorRef,
  type GridCell,
  type GridColumn,
  type Item,
  type Rectangle,
} from '@glideapps/glide-data-grid';
import { createRoot, type Root } from 'react-dom/client';
import { WINDOW_ROWS } from '../store.ts';
import type { Adapter, AdapterContext } from '../types.ts';

const THEME = {
  bgCell: '#1e1e1e',
  bgHeader: '#252526',
  bgHeaderHasFocus: '#252526',
  bgHeaderHovered: '#2a2d2e',
  textDark: '#cccccc',
  textHeader: '#cccccc',
  textMedium: '#9d9d9d',
  borderColor: '#3c3c3c',
  fontFamily: 'Segoe UI, system-ui, sans-serif',
  baseFontStyle: '13px',
  headerFontStyle: '600 13px',
  cellHorizontalPadding: 8,
};

let root: Root | undefined;
let host: HTMLElement;
let editor: DataEditorRef | null = null;
let range: [number, number] = [0, 0];

function App({ ctx }: { ctx: AdapterContext }) {
  const columns: GridColumn[] = ctx.columns.map((c, i) => ({ id: String(i), title: c.name, width: c.width }));
  const getCellContent = ([col, row]: Item): GridCell => {
    const value = ctx.store.getCell(row, col);
    if (value === undefined) return { kind: GridCellKind.Loading, allowOverlay: false };
    return { kind: GridCellKind.Text, data: value ?? '', displayData: value ?? 'NULL', allowOverlay: false };
  };
  const onVisibleRegionChanged = (r: Rectangle) => {
    range = [r.y, r.y + r.height];
    ctx.store.request(r.y, r.y + r.height);
  };
  return (
    <DataEditor
      ref={(r) => { editor = r; }}
      columns={columns}
      rows={ctx.rowCount}
      getCellContent={getCellContent}
      rowHeight={ctx.rowHeight}
      headerHeight={ctx.headerHeight}
      width="100%"
      height="100%"
      smoothScrollX
      smoothScrollY
      onVisibleRegionChanged={onVisibleRegionChanged}
      theme={THEME}
    />
  );
}

export const glideAdapter: Adapter = {
  name: 'Glide Data Grid (canvas)',
  mount(el, ctx) {
    host = el;
    ctx.store.onLoad = (w) => {
      const from = Math.max(range[0], w * WINDOW_ROWS);
      const to = Math.min(range[1], (w + 1) * WINDOW_ROWS - 1);
      const cells: { cell: Item }[] = [];
      for (let row = from; row <= to; row++) for (let col = 0; col < ctx.columns.length; col++) cells.push({ cell: [col, row] });
      editor?.updateCells(cells);
    };
    root = createRoot(el);
    root.render(<App ctx={ctx} />);
  },
  scroller: () => host.querySelector<HTMLElement>('.dvn-scroller')!,
  visibleRange: () => range,
  destroy: () => root?.unmount(),
};
