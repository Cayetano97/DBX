// The export page: what to export (a tree of schemas, tables, views and columns, with what was clicked in the tree already chosen), how
// (the format, the data and the structure), and where (a file or a folder). The host reads the catalog and runs the job; this page keeps
// what the person has chosen until they press Export, then shows how far the export has got and how it ended.
import '../table/table.css';
import './export.css';
import { followTheme } from '../theme.ts';
import type { ColumnEntry, HostMessage, ObjectEntry, PageFormat, PageInit, PageItem, PageMessage, PageProbe, PageRequest } from '../../export/protocol.ts';
import type { ExportJobResult, ObjectKind } from '../../worker/protocol.ts';
import { el, fmt, icon } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: PageMessage): void => vscode.postMessage(message);

// ---- what the page knows --------------------------------------------------------------------------------------------------------

interface Col extends ColumnEntry {
  on: boolean;
}

interface Obj extends ObjectEntry {
  on: boolean;
  open: boolean;
  cols?: Col[];
  loadingCols?: boolean;
  colError?: string;
}

interface Sch {
  name: string;
  open: boolean;
  loading: boolean;
  objs?: Obj[];
  error?: string;
  /** What is done once the tables of the schema are known (a schema that is chosen before it is loaded). */
  then: ((schema: Sch) => void)[];
}

interface FormatInfo {
  id: PageFormat;
  label: string;
  hint: string;
  extension: string;
}

const FORMATS: FormatInfo[] = [
  { id: 'csv', label: 'CSV', hint: 'Comma-separated, UTF-8: what most tools expect.', extension: 'csv' },
  { id: 'csv-excel', label: 'CSV for Excel', hint: 'Semicolon-separated, with a byte order mark: Excel in Spanish and other languages that write 1,5 opens it in columns.', extension: 'csv' },
  { id: 'tsv', label: 'TSV', hint: 'Tab-separated: pastes into a spreadsheet.', extension: 'tsv' },
  { id: 'json', label: 'JSON', hint: 'An array of objects. Numbers, booleans and JSON columns keep their type.', extension: 'json' },
  { id: 'ndjson', label: 'JSON Lines', hint: 'One object per line: easy to read as a stream and to load back.', extension: 'ndjson' },
  { id: 'sql', label: 'SQL', hint: 'INSERT statements in the dialect of this database, with the CREATE statements when asked: it loads back into the same kind of database.', extension: 'sql' },
];

const isCsv = (format: PageFormat): boolean => format === 'csv' || format === 'csv-excel' || format === 'tsv';

let init: PageInit | undefined;
const schemas: Sch[] = [];
let filter = '';
const form = {
  format: 'csv' as PageFormat,
  data: true,
  structure: false,
  structureTouched: false,
  layout: 'folder' as 'file' | 'folder',
  layoutTouched: false,
  path: '',
  pathTouched: false,
  header: true,
  nullText: '',
  rowLimit: '',
  parallel: 4,
};
let phase: 'form' | 'running' | 'done' = 'form';
let progress: Extract<HostMessage, { type: 'progress' }> | undefined;
let outcome: { result?: ExportJobResult; failure?: string } = {};
let notice = '';

// ---- helpers --------------------------------------------------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${fmt(n)} ${t(n === 1 ? one : many)}`;
const isView = (kind: ObjectKind): boolean => kind === 'view' || kind === 'matview';
const sanitize = (name: string): string => name.replace(/[\\/:*?"<>|\0-\x1f]+/g, '_').replace(/[. ]+$/, '') || 'export';
const visible = (o: Obj): boolean => filter === '' || o.name.toLowerCase().includes(filter);

function selectedItems(): PageItem[] {
  const items: PageItem[] = [];
  for (const s of schemas) {
    for (const o of s.objs ?? []) {
      if (!o.on) continue;
      const partial = o.cols && o.cols.some((c) => !c.on);
      items.push({ schema: s.name, name: o.name, kind: o.kind, ...(partial ? { columns: o.cols!.filter((c) => c.on).map((c) => c.name) } : {}) });
    }
  }
  return items;
}

const format = (): FormatInfo => FORMATS.find((f) => f.id === form.format)!;

/** The extension the file gets: what is written without rows is SQL. */
const extension = (): string => (form.data ? format().extension : 'sql');

/** Whether everything can go in one file: SQL can hold it all, and so can a format that is asked to write one table without a structure. */
function fileAllowed(count: number): boolean {
  if (form.format === 'sql' || !form.data) return true;
  return count === 1 && !form.structure;
}

function suggestion(count: number): string {
  if (!init) return '';
  const name = sanitize(count === 1 && init.target.scope !== 'database' ? (selectedItems()[0]?.name ?? init.label) : init.label);
  const folder = init.folder.endsWith(init.separator) ? init.folder : `${init.folder}${init.separator}`;
  return form.layout === 'file' ? `${folder}${name}.${extension()}` : `${folder}${name}${count === 1 ? '' : '-export'}`;
}

// ---- the tree -------------------------------------------------------------------------------------------------------------------

const schemaOf = (name: string): Sch | undefined => schemas.find((s) => s.name === name);

function loadSchema(s: Sch, then?: (schema: Sch) => void): void {
  if (s.objs) {
    then?.(s);
    return;
  }
  if (then) s.then.push(then);
  if (s.loading) return;
  s.loading = true;
  s.error = undefined;
  post({ type: 'objects', schema: s.name });
  render();
}

function loadColumns(s: Sch, o: Obj, then?: () => void): void {
  if (o.cols) {
    then?.();
    return;
  }
  if (o.loadingCols) return;
  o.loadingCols = true;
  o.colError = undefined;
  pendingColumns.set(`${s.name}\u0001${o.name}`, then);
  post({ type: 'columns', schema: s.name, table: o.name });
  render();
}

const pendingColumns = new Map<string, (() => void) | undefined>();

/** Chooses or drops what is shown of a schema (all of it, or what the filter shows). */
function setSchema(s: Sch, on: boolean): void {
  loadSchema(s, () => {
    for (const o of s.objs ?? []) if (visible(o)) setObject(o, on, false);
    update();
  });
}

function setObject(o: Obj, on: boolean, redraw = true): void {
  o.on = on;
  // a table that is chosen again has its columns chosen again, if it was left with none
  if (on && o.cols && !o.cols.some((c) => c.on)) for (const c of o.cols) c.on = true;
  if (redraw) update();
}

function setColumn(o: Obj, c: Col, on: boolean): void {
  c.on = on;
  o.on = o.cols!.some((x) => x.on);
  update();
}

function schemaState(s: Sch): 'all' | 'some' | 'none' {
  const shown = (s.objs ?? []).filter(visible);
  const on = shown.filter((o) => o.on).length;
  return on === 0 ? 'none' : on === shown.length ? 'all' : 'some';
}

function objectState(o: Obj): 'all' | 'some' | 'none' {
  if (!o.on) return 'none';
  return o.cols && o.cols.some((c) => !c.on) ? 'some' : 'all';
}

function check(label: string, state: 'all' | 'some' | 'none', onChange: (on: boolean) => void): HTMLInputElement {
  const box = el('input', 'ex-check');
  box.type = 'checkbox';
  box.checked = state === 'all';
  box.indeterminate = state === 'some';
  box.setAttribute('aria-label', t(label));
  // (a box that is half chosen becomes chosen when it is clicked)
  box.addEventListener('change', () => onChange(box.checked));
  box.addEventListener('click', (e) => e.stopPropagation());
  return box;
}

function twisty(open: boolean, label: string, loading: boolean, toggle: () => void): HTMLElement {
  const button = el('button', 'ex-twisty');
  button.type = 'button';
  button.setAttribute('aria-expanded', String(open));
  button.setAttribute('aria-label', open ? t('Collapse {0}', label) : t('Expand {0}', label));
  button.append(icon(loading ? 'loading codicon-modifier-spin' : open ? 'chevron-down' : 'chevron-right'));
  button.addEventListener('click', toggle);
  return button;
}

const tree = el('div', 'ex-tree');
tree.setAttribute('role', 'tree');
tree.setAttribute('aria-label', t('What to export'));
tree.setAttribute('aria-multiselectable', 'true');

function row(level: number, className = ''): HTMLDivElement {
  const node = el('div', `ex-row ${className}`.trim());
  node.setAttribute('role', 'treeitem');
  node.setAttribute('aria-level', String(level));
  node.style.paddingLeft = `${4 + (level - 1) * 16}px`;
  return node;
}

function renderTree(): void {
  const scroll = tree.scrollTop;
  const rows: HTMLElement[] = [];
  const empty = schemas.length === 0;
  for (const s of schemas) {
    const state = schemaState(s);
    const shown = (s.objs ?? []).filter(visible);
    // while there is a filter, a schema with nothing that matches is not worth showing (one that is not loaded yet is: it may have it)
    if (filter !== '' && s.objs && shown.length === 0) continue;
    const r = row(1, 'ex-schema');
    r.setAttribute('aria-expanded', String(s.open));
    r.append(twisty(s.open, s.name, s.loading, () => toggleSchema(s)), check(t('Export all of {0}', s.name), state, (on) => setSchema(s, on)), icon('symbol-namespace'), el('span', 'ex-name', s.name));
    if (s.objs) {
      const chosen = s.objs.filter((o) => o.on).length;
      const all = plural(s.objs.length, 'object');
      r.append(el('span', 'ex-meta', state === 'none' ? all : t('{0} of {1}', fmt(chosen), all)));
    }
    r.addEventListener('dblclick', () => toggleSchema(s));
    rows.push(r);
    if (!s.open) continue;
    if (s.error) rows.push(note(2, t('Could not read this schema: {0}', s.error), true));
    else if (s.loading) rows.push(note(2, 'Loading…'));
    else if (s.objs && shown.length === 0) rows.push(note(2, filter === '' ? 'Nothing here.' : 'Nothing matches the filter.'));
    for (const o of shown) {
      const or = row(2, `ex-object${o.on ? ' ex-on' : ''}`);
      or.setAttribute('aria-expanded', String(o.open));
      or.append(
        twisty(o.open, o.name, o.loadingCols === true, () => toggleObject(s, o)),
        check(t('Export {0}', o.name), objectState(o), (on) => setObject(o, on)),
        icon(isView(o.kind) ? 'eye' : o.kind === 'foreign' ? 'link-external' : 'table'),
        el('span', 'ex-name', o.name),
      );
      const partial = o.cols ? o.cols.filter((c) => c.on).length : 0;
      const meta = o.cols && o.cols.some((c) => !c.on)
        ? t('{0} of {1}', fmt(partial), plural(o.cols.length, 'column'))
        : o.rows !== null && o.rows >= 0
          ? t('~{0} {1}', fmt(o.rows), t(o.rows === 1 ? 'row' : 'rows'))
          : isView(o.kind) ? t('view') : '';
      if (meta) or.append(el('span', 'ex-meta', meta));
      or.addEventListener('dblclick', () => toggleObject(s, o));
      or.dataset.object = `${s.name}.${o.name}`;
      rows.push(or);
      if (!o.open) continue;
      if (o.colError) rows.push(note(3, t('Could not read the columns: {0}', o.colError), true));
      else if (!o.cols) rows.push(note(3, 'Loading…'));
      for (const c of o.cols ?? []) {
        const cr = row(3, 'ex-column');
        cr.append(el('span', 'ex-twisty-space'), check(t('Export column {0}', c.name), c.on ? 'all' : 'none', (on) => setColumn(o, c, on)), icon('symbol-field'), el('span', 'ex-name', c.name), el('span', 'ex-meta', c.type));
        rows.push(cr);
      }
    }
  }
  tree.replaceChildren(...(empty ? [note(1, 'This connection has no schemas to export.')] : rows));
  tree.scrollTop = scroll;
}

function note(level: number, text: string, error = false): HTMLElement {
  const n = row(level, `ex-note${error ? ' ex-error' : ''}`);
  n.setAttribute('role', 'none');
  n.append(el('span', 'ex-twisty-space'), el('span', '', t(text)));
  return n;
}

function toggleSchema(s: Sch): void {
  s.open = !s.open;
  if (s.open) loadSchema(s);
  render();
}

function toggleObject(s: Sch, o: Obj): void {
  o.open = !o.open;
  if (o.open) loadColumns(s, o);
  render();
}

// ---- the options ----------------------------------------------------------------------------------------------------------------

const ui = {
  summary: el('div', 'ex-summary'),
  filter: el('input', 'ex-filter'),
  formats: el('div', 'ex-formats'),
  data: el('input'),
  structure: el('input'),
  layoutFile: el('input'),
  layoutFolder: el('input'),
  layoutHint: el('div', 'ex-hint'),
  path: el('input', 'ex-path'),
  browse: el('button', 'ex-button'),
  header: el('input'),
  nullText: el('input', 'ex-short'),
  rowLimit: el('input', 'ex-short'),
  parallel: el('select', 'ex-short'),
  csvOptions: el('div', 'ex-group'),
  folderOptions: el('div', 'ex-group'),
  problem: el('div', 'ex-problem'),
  run: el('button', 'ex-button ex-primary'),
  form: el('div', 'ex-form'),
  status: el('div', 'ex-sub'),
};

function labelled(box: HTMLInputElement, type: 'checkbox' | 'radio', text: string, name?: string): HTMLLabelElement {
  box.type = type;
  if (name) box.name = name;
  const label = el('label', 'ex-option');
  label.append(box, el('span', '', t(text)));
  return label;
}

function field(text: string, control: HTMLElement, hint = ''): HTMLElement {
  const wrapper = el('label', 'ex-field');
  wrapper.append(el('span', 'ex-field-label', t(text)), control);
  if (hint) wrapper.append(el('span', 'ex-hint', t(hint)));
  return wrapper;
}

function section(title: string, ...children: (HTMLElement | string)[]): HTMLElement {
  const s = el('section', 'ex-section');
  s.append(el('h2', '', t(title)), ...children);
  return s;
}

function buildForm(): void {
  ui.filter.type = 'text';
  ui.filter.placeholder = t('Filter tables and views');
  ui.filter.setAttribute('aria-label', t('Filter tables and views'));
  ui.filter.addEventListener('input', () => {
    filter = ui.filter.value.trim().toLowerCase();
    // a schema that is looked into by the filter has to be loaded
    if (filter !== '') for (const s of schemas) if (!s.objs && s.open) loadSchema(s);
    render();
  });

  for (const f of FORMATS) {
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'format';
    radio.value = f.id;
    radio.addEventListener('change', () => {
      form.format = f.id;
      if (!form.structureTouched) form.structure = f.id === 'sql';
      update();
    });
    const card = el('label', 'ex-format');
    card.dataset.format = f.id;
    card.append(radio, el('span', 'ex-format-name', t(f.label)), el('span', 'ex-format-hint', t(f.hint)));
    ui.formats.append(card);
  }

  ui.data.addEventListener('change', () => {
    form.data = ui.data.checked;
    if (!form.data && !form.structure) form.structure = true;
    update();
  });
  ui.structure.addEventListener('change', () => {
    form.structure = ui.structure.checked;
    form.structureTouched = true;
    if (!form.structure && !form.data) form.data = true;
    update();
  });
  ui.layoutFile.addEventListener('change', () => {
    form.layout = 'file';
    form.layoutTouched = true;
    update();
  });
  ui.layoutFolder.addEventListener('change', () => {
    form.layout = 'folder';
    form.layoutTouched = true;
    update();
  });
  ui.path.type = 'text';
  ui.path.spellcheck = false;
  ui.path.addEventListener('input', () => {
    form.path = ui.path.value;
    form.pathTouched = true;
    updateSummary();
  });
  ui.browse.type = 'button';
  ui.browse.textContent = t('Browse…');
  ui.browse.addEventListener('click', () => post({ type: 'browse', layout: form.layout, format: form.format, current: form.path }));
  ui.header.addEventListener('change', () => (form.header = ui.header.checked));
  ui.nullText.type = 'text';
  ui.nullText.placeholder = t('(nothing)');
  ui.nullText.addEventListener('input', () => {
    form.nullText = ui.nullText.value;
    updateSummary();
  });
  ui.rowLimit.type = 'text';
  ui.rowLimit.inputMode = 'numeric';
  ui.rowLimit.placeholder = t('all');
  ui.rowLimit.addEventListener('input', () => {
    form.rowLimit = ui.rowLimit.value.trim();
    updateSummary();
  });
  for (const n of [1, 2, 4, 8]) {
    const option = el('option', '', String(n));
    option.value = String(n);
    ui.parallel.append(option);
  }
  ui.parallel.addEventListener('change', () => (form.parallel = Number(ui.parallel.value)));
  ui.run.type = 'button';
  ui.run.textContent = t('Export');
  ui.run.addEventListener('click', run);

  const all = el('button', 'ex-link');
  all.type = 'button';
  all.textContent = t('Select all');
  all.addEventListener('click', () => selectEverything(true));
  const none = el('button', 'ex-link');
  none.type = 'button';
  none.textContent = t('Clear');
  none.addEventListener('click', () => selectEverything(false));

  ui.csvOptions.append(labelled(ui.header, 'checkbox', 'Column names in the first line'), field('NULL is written as', ui.nullText, 'Nothing by default: an empty text is then written as "".'));
  ui.folderOptions.append(field('Tables read at the same time', ui.parallel, 'Each one is read on a connection of its own.'));

  const left = el('div', 'ex-pane');
  const leftTitle = el('div', 'ex-pane-head');
  leftTitle.append(el('h2', '', t('What to export')), all, none);
  const filterBox = el('div', 'ex-filterbox');
  filterBox.append(ui.filter);
  left.append(leftTitle, filterBox, tree);

  const layout = el('div', 'ex-layout');
  layout.append(labelled(ui.layoutFile, 'radio', 'One file', 'layout'), labelled(ui.layoutFolder, 'radio', 'One file for each table, in a folder', 'layout'), ui.layoutHint);
  const where = el('div', 'ex-where');
  where.append(ui.path, ui.browse);

  ui.form.append(
    section('Format', ui.formats),
    section('Include', labelled(ui.data, 'checkbox', 'The data (the rows)'), labelled(ui.structure, 'checkbox', 'The structure (CREATE statements, with the keys and indexes after the rows)')),
    section('Where', layout, where),
    section('Options', ui.csvOptions, field('Rows of each table', ui.rowLimit, 'Stop after this many rows: a sample of a big table.'), ui.folderOptions),
  );
  const right = el('div', 'ex-pane ex-right');
  right.append(ui.form);

  const main = el('div', 'ex-main');
  main.append(left, right);
  const head = el('div', 'ex-head');
  head.append(el('h1', '', t('Export')));
  head.append(ui.status);
  const foot = el('div', 'ex-foot');
  foot.append(ui.summary, ui.problem, ui.run);
  ui.problem.setAttribute('role', 'status');
  app.replaceChildren(head, main, panel, foot);
}

const app = document.getElementById('app')!;
/** Where the progress and the result of a running export are shown, over the form. */
const panel = el('div', 'ex-panel');
panel.hidden = true;

function selectEverything(on: boolean): void {
  for (const s of schemas) {
    if (s.objs) {
      for (const o of s.objs) if (visible(o)) setObject(o, on, false);
    } else if (on) loadSchema(s, () => setSchema(s, true));
  }
  update();
}

// ---- keeping the form and the tree in step with what is chosen ------------------------------------------------------------------

/** Why this cannot be run yet, or undefined. */
function problem(items: PageItem[]): string | undefined {
  if (items.length === 0) return 'Choose at least one table or view.';
  if (form.path.trim() === '') return form.layout === 'folder' ? 'Choose the folder to write in.' : 'Choose the file to write.';
  if (form.rowLimit !== '' && !/^[1-9]\d*$/.test(form.rowLimit)) return 'The number of rows is a whole number, or nothing for all.';
  return undefined;
}

function updateSummary(): void {
  const items = selectedItems();
  const tables = items.filter((i) => !isView(i.kind)).length;
  const views = items.length - tables;
  const partial = items.filter((i) => i.columns).length;
  const parts = [tables > 0 ? plural(tables, 'table') : '', views > 0 ? plural(views, 'view') : '', partial > 0 ? t('{0} with some columns', fmt(partial)) : ''].filter((p) => p !== '');
  ui.summary.textContent = parts.length > 0 ? parts.join(' · ') : t('Nothing chosen');
  const reason = problem(items);
  ui.problem.textContent = reason === undefined ? notice : t(reason);
  ui.problem.classList.toggle('ex-warning', reason !== undefined && items.length > 0);
  ui.run.disabled = phase !== 'form' || reason !== undefined;
}

function syncForm(): void {
  const items = selectedItems();
  const count = items.length;
  // everything in one file is only possible when the format can hold it
  const canFile = fileAllowed(count);
  if (!canFile) form.layout = 'folder';
  else if (!form.layoutTouched) form.layout = count === 1 || form.format === 'sql' || !form.data ? 'file' : 'folder';
  for (const card of ui.formats.children) {
    const radio = card.querySelector('input')!;
    radio.checked = (card as HTMLElement).dataset.format === form.format;
    card.classList.toggle('ex-selected', radio.checked);
  }
  ui.data.checked = form.data;
  ui.structure.checked = form.structure;
  ui.layoutFile.checked = form.layout === 'file';
  ui.layoutFolder.checked = form.layout === 'folder';
  ui.layoutFile.disabled = !canFile;
  ui.layoutHint.textContent = canFile
    ? ''
    : form.structure && form.data && form.format !== 'sql'
      ? 'The structure is SQL, so in this format it goes in files of its own: use a folder, or choose SQL.'
      : 'This format holds one table in a file: use a folder for several, or choose SQL.';
  ui.layoutHint.hidden = ui.layoutHint.textContent === '';
  if (!form.pathTouched) form.path = suggestion(count);
  ui.path.value = form.path;
  ui.path.setAttribute('aria-label', form.layout === 'folder' ? 'Folder to write the files in' : 'File to write');
  ui.csvOptions.hidden = !(form.data && isCsv(form.format));
  ui.folderOptions.hidden = form.layout !== 'folder' || !form.data || count < 2;
  ui.header.checked = form.header;
  ui.nullText.value = form.nullText;
  ui.rowLimit.value = form.rowLimit;
  ui.rowLimit.disabled = !form.data;
  ui.parallel.value = String(form.parallel);
}

function update(): void {
  syncForm();
  renderTree();
  updateSummary();
}

function render(): void {
  renderTree();
  updateSummary();
}

// ---- running ------------------------------------------------------------------------------------------------------------------

function run(): void {
  const items = selectedItems();
  if (problem(items) !== undefined) return;
  const limit = form.rowLimit === '' ? undefined : Number(form.rowLimit);
  const request: PageRequest = {
    format: form.format,
    items,
    data: form.data,
    structure: form.structure,
    layout: form.layout,
    path: form.path,
    header: form.header,
    nullText: form.nullText,
    ...(limit !== undefined ? { rowLimit: limit } : {}),
    parallel: form.parallel,
  };
  phase = 'running';
  progress = undefined;
  outcome = {};
  notice = '';
  post({ type: 'run', request });
  showPanel();
}

function button(text: string, onClick: () => void, className = 'ex-button'): HTMLButtonElement {
  const b = el('button', className, t(text));
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function showPanel(): void {
  const running = phase === 'running';
  ui.form.toggleAttribute('inert', running);
  ui.form.classList.toggle('ex-busy', running);
  tree.toggleAttribute('inert', running);
  tree.classList.toggle('ex-busy', running);
  ui.filter.disabled = running;
  panel.hidden = phase === 'form';
  panel.replaceChildren();
  if (phase === 'form') {
    updateSummary();
    return;
  }
  if (phase === 'running') {
    const p = progress;
    const bar = el('div', 'ex-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', t('Export progress'));
    const fill = el('div', 'ex-bar-fill');
    if (p && p.total > 0) {
      const pct = Math.min(100, Math.round((p.done / p.total) * 100));
      fill.style.width = `${pct}%`;
      bar.setAttribute('aria-valuenow', String(pct));
    } else bar.classList.add('ex-indeterminate');
    bar.append(fill);
    const line = p ? `${p.total > 0 ? `${fmt(p.done)} ${t('of {0}', plural(p.total, 'table'))} · ` : ''}${plural(p.rows, 'row')} · ${formatBytes(p.bytes)}` : t('Starting…');
    const now = el('div', 'ex-current', p?.current ? t('Reading {0}', p.current) : '');
    panel.append(el('div', 'ex-panel-title', t('Exporting…')), bar, el('div', 'ex-progress-line', line), now, button('Cancel', () => post({ type: 'cancel' })));
    ui.run.disabled = true;
    return;
  }
  // done
  const failure = outcome.failure;
  const result = outcome.result;
  if (failure !== undefined) {
    panel.append(el('div', 'ex-panel-title ex-error', t('The export failed')), el('div', 'ex-result-line', failure), button('Back', back));
    return;
  }
  if (!result) return;
  const seconds = result.ms < 1000 ? `${Math.round(result.ms)} ms` : `${(result.ms / 1000).toFixed(1)} s`;
  panel.append(el('div', 'ex-panel-title', t(result.cancelled ? 'Stopped' : result.errors.length > 0 ? 'Exported, with problems' : 'Exported')));
  const kept = result.cancelled && result.files.length > 0 ? ' ' + t('The files that were finished are kept; the one being written is gone.') : '';
  const done = result.cancelled
    ? t('Stopped after {0} in {1} ({2}) in {3}.{4}', plural(result.rows, 'row'), plural(result.files.length, 'file'), formatBytes(result.bytes), seconds, kept)
    : t('{0} in {1} ({2}) in {3}.', plural(result.rows, 'row'), plural(result.files.length, 'file'), formatBytes(result.bytes), seconds);
  panel.append(el('div', 'ex-result-line', done));
  if (result.notes.length > 0) {
    const list = el('ul', 'ex-notes');
    for (const n of result.notes) list.append(el('li', '', n));
    panel.append(list);
  }
  if (result.errors.length > 0) {
    const list = el('ul', 'ex-notes ex-error');
    for (const e of result.errors) list.append(el('li', '', `${e.table}: ${e.message}`));
    panel.append(list);
  }
  if (result.files.length > 0) {
    const files = el('ul', 'ex-files');
    for (const f of result.files.slice(0, 8)) {
      const li = el('li');
      const link = el('button', 'ex-link', f.path);
      link.type = 'button';
      link.title = t('Show in the file explorer');
      link.addEventListener('click', () => post({ type: 'reveal', path: f.path }));
      li.append(link, el('span', 'ex-meta', ` ${formatBytes(f.bytes)}`));
      files.append(li);
    }
    if (result.files.length > 8) files.append(el('li', 'ex-meta', t('… and {0} more', fmt(result.files.length - 8))));
    panel.append(files);
  }
  const actions = el('div', 'ex-actions');
  if (result.files[0]) actions.append(button('Show in Folder', () => post({ type: 'reveal', path: result.files[0].path }), 'ex-button ex-primary'));
  if (result.files.length === 1 && result.bytes <= 50 * 1024 * 1024) actions.append(button('Open', () => post({ type: 'open', path: result.files[0].path })));
  actions.append(button('Back', back));
  panel.append(actions);
}

function back(): void {
  phase = 'form';
  showPanel();
  update();
}

// ---- what the host says ---------------------------------------------------------------------------------------------------------

/** Chooses what the person clicked on in the tree, as far as it is known. */
function applyTarget(s: Sch): void {
  if (!init) return;
  const t = init.target;
  if (t.scope === 'database') {
    for (const o of s.objs ?? []) o.on = true;
  } else if (s.name === t.schema) {
    if (t.scope === 'schema') {
      for (const o of s.objs ?? []) o.on = t.only === undefined || (t.only === 'views') === isView(o.kind);
    } else {
      const o = s.objs?.find((x) => x.name === t.object);
      if (o) {
        o.on = true;
        if (t.scope === 'column') {
          o.open = true;
          loadColumns(s, o, () => {
            for (const c of o.cols ?? []) c.on = c.name === t.column;
            update();
          });
        }
      }
    }
  }
}

function startPage(message: PageInit): void {
  init = message;
  ui.status.textContent = `${message.connName} · ${message.engine}`;
  const t = message.target;
  const last = message.last;
  form.format = last.format;
  form.header = last.header;
  form.nullText = last.nullText;
  form.parallel = last.parallel;
  form.structure = last.format === 'sql';
  form.layout = last.layout;
  schemas.length = 0;
  for (const name of message.schemas) schemas.push({ name, open: false, loading: false, then: [] });
  buildForm();
  update();
  // what was clicked: the whole database (every schema is read to choose it), a schema, or a table in one
  if (t.scope === 'database') {
    for (const s of schemas) loadSchema(s, applyTarget);
    if (schemas.length === 1) schemas[0].open = true;
  } else {
    const s = schemaOf(t.schema);
    if (s) {
      s.open = true;
      loadSchema(s, applyTarget);
    }
  }
  render();
}

/** What is drawn and chosen right now (the integration tests ask the real page for it). */
function probe(): PageProbe {
  const checked = [...tree.querySelectorAll<HTMLElement>('.ex-object.ex-on')].map((row) => row.dataset.object ?? '');
  const columns = [...tree.querySelectorAll<HTMLElement>('.ex-column')].filter((row) => row.querySelector('input')?.checked).map((row) => row.querySelector('.ex-name')?.textContent ?? '');
  return { checked, columns, selected: selectedItems(), format: form.format, layout: form.layout, path: form.path, data: form.data, structure: form.structure };
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const m = event.data;
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'probe':
      post({ type: 'probed', probe: probe() });
      break;
    case 'init':
      startPage(m.init);
      break;
    case 'objects': {
      const s = schemaOf(m.schema);
      if (!s) break;
      s.loading = false;
      if (m.error) s.error = m.error;
      s.objs = m.objects.map((o): Obj => ({ ...o, on: false, open: false }));
      const waiting = s.then.splice(0);
      for (const f of waiting) f(s);
      update();
      // the first object that was clicked is brought into view
      if (init && (init.target.scope === 'object' || init.target.scope === 'column') && init.target.schema === s.name) {
        const t = init.target;
        tree.querySelector(`[data-object="${CSS.escape(`${s.name}.${t.object}`)}"]`)?.scrollIntoView({ block: 'center' });
      }
      break;
    }
    case 'columns': {
      const s = schemaOf(m.schema);
      const o = s?.objs?.find((x) => x.name === m.table);
      if (!s || !o) break;
      o.loadingCols = false;
      if (m.error) o.colError = m.error;
      else o.cols = m.columns.map((c): Col => ({ ...c, on: true }));
      const then = pendingColumns.get(`${s.name}\u0001${o.name}`);
      pendingColumns.delete(`${s.name}\u0001${o.name}`);
      then?.();
      update();
      break;
    }
    case 'picked':
      if (m.path) {
        form.path = m.path;
        form.pathTouched = true;
        update();
      }
      break;
    case 'progress':
      progress = m;
      if (phase === 'running') showPanel();
      break;
    case 'done':
      phase = 'done';
      outcome = { result: m.result };
      showPanel();
      break;
    case 'failed':
      if (phase === 'running') {
        phase = 'done';
        outcome = { failure: m.message };
        showPanel();
      } else {
        notice = m.message;
        updateSummary();
      }
      break;
  }
});

post({ type: 'ready' });
