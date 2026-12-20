// The ER diagram page: tables as boxes with their columns, foreign keys as lines with their cardinality, laid out by src/er/layout.ts. Drag to move
// around, wheel to zoom, click a table to see what it is tied to, double-click (or Enter) to open its data. The host sends the model; everything
// here is drawing it and answering the mouse and the keyboard. Only classes are used for colours, so the page follows the DBX theme.
import '../table/table.css';
import './er.css';
import { followTheme } from '../theme.ts';
import { layout, type ColumnsShown, type Edge, type Layout } from '../../er/layout.ts';
import { toMermaid, type ErModel } from '../../er/model.ts';
import type { ErInit, FromEr, ToEr } from '../../er/protocol.ts';
import { el, fmt, icon, tool } from '../dom.ts';
import { t as tr } from '../i18n.ts';
import { xmlSafe } from '../xml.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromEr): void => vscode.postMessage(message);

const NS = 'http://www.w3.org/2000/svg';
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, className = ''): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (className) node.setAttribute('class', className);
  return node;
};

const HEAD = 28;
const ROW = 19;
const MIN_ZOOM = 0.08;
const MAX_ZOOM = 3;

class ErPage {
  private init: ErInit | undefined;
  private model: ErModel | undefined;
  private picture: Layout | undefined;
  private mode: ColumnsShown = 'all';
  private selected: string | undefined;
  private query = '';
  private zoom = 1;
  private tx = 0;
  private ty = 0;
  private readonly app: HTMLElement;
  private readonly bar = el('div', 'dbx-toolbar');
  private readonly title = el('div', 'dbx-title');
  private readonly search = el('input', 'dbx-er-search');
  private readonly columnsSelect = el('select', 'dbx-er-select');
  private readonly status = el('div', 'dbx-er-status');
  private readonly stage = el('div', 'dbx-er-stage');
  private readonly svg = svgEl('svg', { role: 'group', 'aria-label': tr('Entity relationship diagram') }, 'dbx-er-svg');
  private readonly viewport = svgEl('g');
  private readonly description = el('ul', 'dbx-er-sr');
  private readonly fit = tool('screen-full', 'Fit', 'Fit the whole diagram in the window (0)', 'fit');
  private readonly zoomIn = tool('zoom-in', '', 'Zoom in (+)', 'zoom-in');
  private readonly zoomOut = tool('zoom-out', '', 'Zoom out (-)', 'zoom-out');
  private readonly refresh = tool('refresh', 'Refresh', 'Read the catalog again', 'refresh');
  private readonly all = tool('type-hierarchy', 'Whole schema', 'Show every table of the schema, not only the neighbours of this one', 'all');
  private readonly saveSvg = tool('save', 'Save SVG', 'Save the diagram as an SVG image', 'save-svg');
  private readonly copyMermaid = tool('copy', 'Copy Mermaid', 'Copy the diagram as Mermaid text (GitHub, wikis and AI tools draw it)', 'copy-mermaid');
  private dragged = false;
  private dragging: { x: number; y: number; tx: number; ty: number; moved: boolean } | undefined;

  constructor(app: HTMLElement) {
    this.app = app;
    this.search.type = 'search';
    this.search.placeholder = tr('Find a table');
    this.search.setAttribute('aria-label', tr('Find a table'));
    this.columnsSelect.setAttribute('aria-label', tr('Columns shown'));
    for (const [value, label] of [['all', tr('All columns')], ['keys', tr('Keys only')], ['none', tr('Names only')]] as const) {
      const option = el('option', '', label);
      option.value = value;
      this.columnsSelect.append(option);
    }
    this.all.hidden = true;
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', tr('Diagram'));
    this.bar.append(this.search, this.columnsSelect, el('span', 'dbx-sep'), this.fit, this.zoomOut, this.zoomIn, el('span', 'dbx-sep'), this.all, this.refresh, this.saveSvg, this.copyMermaid, this.title);
    this.svg.append(this.viewport);
    this.stage.append(this.svg);
    this.stage.tabIndex = 0;
    this.description.className = 'dbx-er-sr';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    this.app.append(this.bar, this.stage, this.status, this.description);
    this.wire();
  }

  show(init: ErInit): void {
    const first = this.init === undefined;
    this.init = init;
    this.model = init.model;
    this.selected = init.focus ?? (this.selected && init.model.tables.some((t) => t.id === this.selected) ? this.selected : undefined);
    this.title.textContent = [init.connection, init.environment ? `[${init.environment}]` : undefined, init.model.schemas.join(', ')].filter(Boolean).join(' · ');
    this.all.hidden = init.model.omitted === 0;
    this.render();
    if (first || init.focus) this.fitAll();
    this.updateStatus();
  }

  private wire(): void {
    this.search.addEventListener('input', () => {
      this.query = this.search.value.trim().toLowerCase();
      this.applyFocus();
      const hit = this.picture?.boxes.find((b) => this.query !== '' && b.label.toLowerCase().includes(this.query));
      if (hit) this.centreOn(hit.id);
    });
    this.columnsSelect.addEventListener('change', () => {
      this.mode = this.columnsSelect.value as ColumnsShown;
      this.render();
      this.fitAll();
    });
    this.fit.addEventListener('click', () => this.fitAll());
    this.zoomIn.addEventListener('click', () => this.zoomBy(1.25));
    this.zoomOut.addEventListener('click', () => this.zoomBy(0.8));
    this.refresh.addEventListener('click', () => post({ type: 'refresh' }));
    this.all.addEventListener('click', () => post({ type: 'all' }));
    this.copyMermaid.addEventListener('click', () => this.model && post({ type: 'copy', text: toMermaid(this.model), what: 'The Mermaid diagram' }));
    this.saveSvg.addEventListener('click', () => this.picture && post({ type: 'saveSvg', svg: this.standaloneSvg() }));
    this.stage.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (e.ctrlKey || !e.shiftKey) this.zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY);
        else {
          this.tx -= e.deltaY;
          this.apply();
        }
      },
      { passive: false },
    );
    this.stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      // the pointer is captured only once it moves: capturing at once would send the click to the page instead of the table
      this.dragging = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, moved: false };
    });
    this.stage.addEventListener('pointermove', (e) => {
      const d = this.dragging;
      if (!d) return;
      if (!d.moved && Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) {
        d.moved = true;
        this.stage.setPointerCapture(e.pointerId);
      }
      if (!d.moved) return;
      this.tx = d.tx + (e.clientX - d.x);
      this.ty = d.ty + (e.clientY - d.y);
      this.apply();
    });
    this.stage.addEventListener('pointerup', (e) => {
      const d = this.dragging;
      this.dragging = undefined;
      if (this.stage.hasPointerCapture(e.pointerId)) this.stage.releasePointerCapture(e.pointerId);
      // the click that ends a drag comes after this: it must not select what the pointer was let go over
      if (d?.moved) setTimeout(() => (this.dragged = false), 0), (this.dragged = true);
      // a click that moved nothing, on nothing, clears the selection
      if (d && !d.moved && !(e.target as Element).closest('.dbx-er-table')) this.select(undefined);
    });
    this.stage.addEventListener('keydown', (e) => {
      const step = 60;
      switch (e.key) {
        case '+':
        case '=':
          this.zoomBy(1.25);
          break;
        case '-':
          this.zoomBy(0.8);
          break;
        case '0':
          this.fitAll();
          break;
        case 'ArrowLeft':
          this.tx += step;
          this.apply();
          break;
        case 'ArrowRight':
          this.tx -= step;
          this.apply();
          break;
        case 'ArrowUp':
          this.ty += step;
          this.apply();
          break;
        case 'ArrowDown':
          this.ty -= step;
          this.apply();
          break;
        case 'Escape':
          this.select(undefined);
          break;
        default:
          return;
      }
      e.preventDefault();
    });
    window.addEventListener('resize', () => this.apply());
  }

  // ---- drawing ----

  private render(): void {
    const model = this.model;
    if (!model) return;
    const picture = layout(model, { columns: this.mode, charWidth: 7.3, headerHeight: HEAD, rowHeight: ROW });
    this.picture = picture;
    this.viewport.replaceChildren();
    const edges = svgEl('g', {}, 'dbx-er-edges');
    for (const edge of picture.edges) edges.append(this.drawEdge(edge));
    const tables = svgEl('g', {}, 'dbx-er-tables');
    for (const box of picture.boxes) tables.append(this.drawTable(box));
    this.viewport.append(edges, tables);
    // the same content for a screen reader: the tables and what each points to
    this.description.replaceChildren();
    const nameOf = (id: string): string => picture.boxes.find((b) => b.id === id)?.label ?? '';
    for (const t of picture.boxes) {
      const out = picture.edges.filter((e) => e.from === t.id).map((e) => e.optional ? tr('{0} (optional)', nameOf(e.to)) : nameOf(e.to));
      this.description.append(el('li', '', tr('{0}: {1} columns shown{2}', t.label, t.rows.length, out.length ? tr(', refers to {0}', out.join(', ')) : '')));
    }
    this.applyFocus();
    this.apply();
  }

  private drawEdge(edge: Edge): SVGGElement {
    const g = svgEl('g', { 'data-from': edge.from, 'data-to': edge.to }, 'dbx-er-edge');
    const title = svgEl('title');
    title.textContent = tr('{0}{1}{2}', edge.relation, edge.optional ? tr(' (a row may have no parent)') : '', edge.one ? tr(' (one to one)') : '');
    g.append(title, svgEl('path', { d: edge.d }, `dbx-er-line${edge.optional ? ' dbx-er-optional' : ''}`));
    // the parent end: one (a bar), or zero or one (a bar and a ring); the child end: many (a crow's foot), or one (a bar)
    const mark = (end: Edge['start'], parent: boolean): SVGGElement => {
      const dir = end.side === 'left' ? -1 : 1;
      const m = svgEl('g', {}, 'dbx-er-mark');
      const x = end.x;
      const y = end.y;
      if (parent || edge.one) {
        m.append(svgEl('path', { d: `M ${x + dir * 9} ${y - 6} L ${x + dir * 9} ${y + 6}` }));
        if (parent && edge.optional) m.append(svgEl('circle', { cx: x + dir * 16, cy: y, r: 4 }, 'dbx-er-ring'));
        else if (parent) m.append(svgEl('path', { d: `M ${x + dir * 13} ${y - 6} L ${x + dir * 13} ${y + 6}` }));
      } else {
        m.append(svgEl('path', { d: `M ${x + dir * 12} ${y} L ${x} ${y - 6} M ${x + dir * 12} ${y} L ${x} ${y + 6} M ${x + dir * 12} ${y} L ${x} ${y}` }));
      }
      return m;
    };
    g.append(mark(edge.start, false), mark(edge.end, true));
    return g;
  }

  private drawTable(box: Layout['boxes'][number]): SVGGElement {
    const model = this.model as ErModel;
    const t = model.tables.find((x) => x.id === box.id);
    const g = svgEl('g', { transform: `translate(${box.x} ${box.y})`, 'data-id': box.id, tabindex: 0, role: 'button', 'aria-label': tr('{0}{1}, {2} columns. Enter selects it, Shift+Enter opens its data.', box.label, box.external ? tr(' (another schema)') : '', t?.columns.length ?? 0) }, `dbx-er-table${box.external ? ' dbx-er-external' : ''}`);
    g.append(svgEl('rect', { width: box.w, height: box.h, rx: 5 }, 'dbx-er-box'), svgEl('path', { d: `M 0 ${HEAD} H ${box.w}` }, 'dbx-er-rule'));
    const title = svgEl('text', { x: 10, y: HEAD / 2 + 4.5 }, 'dbx-er-title');
    title.textContent = box.label.length > Math.floor((box.w - 20) / 7.6) ? `${box.label.slice(0, Math.floor((box.w - 20) / 7.6) - 1)}…` : box.label;
    g.append(title);
    box.rows.forEach((row, i) => {
      const y = HEAD + 3 + i * ROW + ROW / 2 + 4;
      const badge = row.pk && row.fk ? tr('PK FK') : row.pk ? tr('PK') : row.fk ? tr('FK') : '';
      if (badge) {
        const b = svgEl('text', { x: 8, y }, row.fk && !row.pk ? 'dbx-er-badge dbx-er-fk' : 'dbx-er-badge dbx-er-pk');
        b.textContent = badge;
        g.append(b);
      }
      const name = svgEl('text', { x: 42, y }, `dbx-er-col${row.nullable || row.pk ? '' : ' dbx-er-notnull'}`);
      name.textContent = row.name;
      g.append(name);
      if (row.type) {
        const type = svgEl('text', { x: box.w - 8, y, 'text-anchor': 'end' }, 'dbx-er-type');
        type.textContent = row.type.length > 22 ? `${row.type.slice(0, 21)}…` : row.type;
        g.append(type);
      }
    });
    g.addEventListener('click', (e) => {
      if (this.dragged) return;
      e.stopPropagation();
      this.select(box.id === this.selected ? undefined : box.id);
    });
    g.addEventListener('dblclick', () => this.open(box.id));
    g.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) this.open(box.id);
        else this.select(box.id === this.selected ? undefined : box.id);
      }
    });
    return g;
  }

  // ---- state ----

  private select(id: string | undefined): void {
    this.selected = id;
    this.applyFocus();
    this.updateStatus();
  }

  private open(id: string): void {
    const t = this.model?.tables.find((x) => x.id === id);
    if (t) post({ type: 'open', schema: t.schema, name: t.name });
  }

  /** Dims what is not tied to the selected table, and what the search does not find. */
  private applyFocus(): void {
    const picture = this.picture;
    if (!picture) return;
    const related = new Set<string>();
    if (this.selected) {
      related.add(this.selected);
      for (const e of picture.edges) {
        if (e.from === this.selected) related.add(e.to);
        if (e.to === this.selected) related.add(e.from);
      }
    }
    const found = new Set(this.query === '' ? [] : picture.boxes.filter((b) => b.label.toLowerCase().includes(this.query)).map((b) => b.id));
    const focus = this.selected !== undefined || this.query !== '';
    this.stage.classList.toggle('dbx-er-focus', focus);
    for (const node of this.viewport.querySelectorAll<SVGGElement>('.dbx-er-table')) {
      const id = node.dataset.id as string;
      node.classList.toggle('dbx-er-selected', id === this.selected);
      node.classList.toggle('dbx-er-related', this.selected !== undefined && id !== this.selected && related.has(id));
      node.classList.toggle('dbx-er-found', found.has(id));
      node.setAttribute('aria-pressed', String(id === this.selected));
    }
    for (const node of this.viewport.querySelectorAll<SVGGElement>('.dbx-er-edge')) {
      const on = this.selected !== undefined && (node.dataset.from === this.selected || node.dataset.to === this.selected);
      node.classList.toggle('dbx-er-on', on);
    }
  }

  private updateStatus(): void {
    const m = this.model;
    const init = this.init;
    if (!m || !init) return;
    const tables = m.tables.filter((t) => !t.external).length;
    const parts = [`${fmt(tables)} of ${fmt(init.total)} tables`, `${fmt(m.relations.length)} relations`];
    if (this.selected) {
      const t = m.tables.find((x) => x.id === this.selected);
      if (t) {
        const out = m.relations.filter((r) => r.from === t.id).length;
        const into = m.relations.filter((r) => r.to === t.id).length;
        parts.push(`${t.name}: refers to ${out}, referred to by ${into} (Shift+Enter or double-click opens it)`);
      }
    }
    this.status.textContent = parts.join(' · ');
  }

  // ---- pan and zoom ----

  private apply(): void {
    this.viewport.setAttribute('transform', `translate(${this.tx} ${this.ty}) scale(${this.zoom})`);
  }

  private zoomBy(factor: number, clientX?: number, clientY?: number): void {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    const rect = this.stage.getBoundingClientRect();
    const px = (clientX ?? rect.left + rect.width / 2) - rect.left;
    const py = (clientY ?? rect.top + rect.height / 2) - rect.top;
    // the point under the pointer stays where it is
    this.tx = px - ((px - this.tx) / this.zoom) * next;
    this.ty = py - ((py - this.ty) / this.zoom) * next;
    this.zoom = next;
    this.apply();
  }

  private fitAll(): void {
    const p = this.picture;
    if (!p) return;
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(200, rect.width);
    const h = Math.max(200, rect.height);
    const pad = 40;
    this.zoom = Math.min(1, Math.max(MIN_ZOOM, Math.min((w - pad * 2) / Math.max(1, p.width), (h - pad * 2) / Math.max(1, p.height))));
    this.tx = (w - p.width * this.zoom) / 2;
    this.ty = Math.max(pad / 2, (h - p.height * this.zoom) / 2);
    this.apply();
  }

  private centreOn(id: string): void {
    const b = this.picture?.boxes.find((x) => x.id === id);
    if (!b) return;
    const rect = this.stage.getBoundingClientRect();
    this.tx = rect.width / 2 - (b.x + b.w / 2) * this.zoom;
    this.ty = rect.height / 2 - (b.y + b.h / 2) * this.zoom;
    this.apply();
  }

  // ---- export ----

  /** The diagram as a standalone SVG: the colours the page shows are written into it, since a file has no style sheet. */
  private standaloneSvg(): string {
    const p = this.picture as Layout;
    const margin = 24;
    const clone = this.viewport.cloneNode(true) as SVGGElement;
    const originals = this.viewport.querySelectorAll<SVGElement>('*');
    const copies = clone.querySelectorAll<SVGElement>('*');
    originals.forEach((node, i) => {
      const style = getComputedStyle(node);
      const copy = copies[i];
      if (!copy) return;
      for (const [attr, prop] of [['fill', 'fill'], ['stroke', 'stroke'], ['stroke-width', 'stroke-width'], ['stroke-dasharray', 'stroke-dasharray'], ['font-family', 'font-family'], ['font-size', 'font-size'], ['font-weight', 'font-weight'], ['opacity', 'opacity']] as const) {
        const value = style.getPropertyValue(prop);
        if (value && value !== 'none' && !(attr === 'opacity' && value === '1')) copy.setAttribute(attr, value);
        else if (value === 'none' && (attr === 'fill' || attr === 'stroke')) copy.setAttribute(attr, 'none');
      }
      copy.removeAttribute('class');
      copy.removeAttribute('tabindex');
      // the page's working attributes do not belong in a file: data-* carry the table ids, whose NUL separator XML
      // cannot carry at all, and role/aria-* only duplicate what is drawn
      for (const attr of copy.getAttributeNames()) if (attr === 'role' || attr.startsWith('data-') || attr.startsWith('aria-')) copy.removeAttribute(attr);
    });
    clone.setAttribute('transform', `translate(${margin} ${margin})`);
    const background = getComputedStyle(this.stage).backgroundColor;
    // serialized as XML, with the characters XML 1.0 cannot carry dropped: a saved SVG is an XML file, and a strict
    // parser refuses it whole at the first forbidden character (names and labels come from the database)
    const body = new XMLSerializer().serializeToString(clone);
    return xmlSafe(`<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="${NS}" width="${p.width + margin * 2}" height="${p.height + margin * 2}" viewBox="0 0 ${p.width + margin * 2} ${p.height + margin * 2}"><rect width="100%" height="100%" fill="${background}"/>${body}</svg>\n`);
  }
}

const app = document.getElementById('app');
if (!app) throw new Error('no #app');
const page = new ErPage(app);
window.addEventListener('message', (event: MessageEvent<ToEr>) => {
  const message = event.data;
  if (message?.type === 'model') page.show(message.init);
});
window.addEventListener('error', (e) => post({ type: 'log', message: String(e.message) }));
void icon;
post({ type: 'ready' });
