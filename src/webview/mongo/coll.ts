// The MongoDB collection viewer: a page of documents with a filter, a sort and a projection, as a list of documents or as a table of their top-level fields,
// with a button on each to change, copy, duplicate or delete it, a form to insert, and the collection's indexes. Documents are text the host reads back
// (ObjectId("…"), ISODate("…")); what changes the server is a message to the host, which checks the connection's safety settings and asks before it does.
// Only classes are used for colours, so the page follows the DBX theme.
import '../table/table.css';
import '../redis/redis.css';
import './mongo.css';
import { followTheme } from '../theme.ts';
import type { CollInit, DocRow, FromColl, IndexRow, Query, ToColl } from '../../mongo/protocol.ts';
import { el, fmt, tool } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromColl): void => vscode.postMessage(message);

const field = (placeholder: string, label: string, className = ''): HTMLInputElement => {
  const input = el('input', `dbx-rk-input ${className}`.trim());
  input.type = 'text';
  input.placeholder = t(placeholder);
  input.setAttribute('aria-label', t(label));
  input.spellcheck = false;
  return input;
};

const button = (iconName: string, label: string, title: string, onClick: () => void, action: string): HTMLButtonElement => {
  const b = tool(iconName, label, title, action);
  b.setAttribute('aria-label', title);
  b.addEventListener('click', onClick);
  return b;
};

const MAX_COLUMNS = 30;

class CollPage {
  private init: CollInit | undefined;
  private docs: DocRow[] = [];
  private more = false;
  private query: Query = { filter: '', sort: '', projection: '', skip: 0 };
  private count: { count: number; estimated: boolean } | undefined;
  private ms = 0;
  private view: 'list' | 'table' = 'list';
  /** Documents being edited, by index in `docs`, with the text they had when editing began. */
  private readonly editing = new Map<number, string>();
  private readonly expanded = new Set<number>();
  private inserting = false;
  private showIndexes = false;
  private indexes: IndexRow[] = [];
  private readonly app = document.getElementById('app') as HTMLElement;
  private readonly bar = el('div', 'dbx-toolbar');
  private readonly title = el('div', 'dbx-title');
  private readonly queryBar = el('div', 'dbx-mg-query');
  private readonly notice = el('div', 'dbx-rk-notice');
  private readonly content = el('div', 'dbx-rk-body');
  private readonly status = el('div', 'dbx-rk-status dbx-mg-pager');
  private readonly filter = field('{ field: value }   e.g. { age: { $gt: 30 }, name: /^a/i }', 'Filter', 'dbx-mg-filter');
  private readonly sort = field('{ field: 1 }', 'Sort', 'dbx-mg-sort');
  private readonly projection = field('{ field: 1 }', 'Projection', 'dbx-mg-projection');
  private readonly insertButton = button('add', 'Insert', 'Insert a document', () => this.toggleInsert(), 'insert');
  private readonly viewButton = button('table', 'Table', 'Show the documents as a table of their fields', () => this.toggleView(), 'view');
  private readonly indexButton = button('list-tree', 'Indexes', 'Show the indexes of the collection', () => this.toggleIndexes(), 'indexes');
  private busy = false;

  constructor() {
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', t('Collection'));
    this.queryBar.setAttribute('role', 'search');
    this.queryBar.setAttribute('aria-label', t('Query'));
    for (const input of [this.filter, this.sort, this.projection]) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) this.find(0);
      });
    }
    this.queryBar.append(this.filter, this.sort, this.projection, button('search', 'Find', 'Run the query (Enter)', () => this.find(0), 'find'));
    this.bar.append(
      button('refresh', 'Refresh', 'Read the page again (F5)', () => post({ type: 'refresh' }), 'refresh'),
      this.insertButton,
      this.viewButton,
      this.indexButton,
      el('div', 'dbx-sep'),
      button('terminal', 'Console', 'Open a console for this database', () => post({ type: 'console' }), 'console'),
      this.title,
    );
    this.app.append(this.bar, this.queryBar, this.notice, this.content, this.status);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'F5') {
        e.preventDefault();
        post({ type: 'refresh' });
      }
    });
    window.addEventListener('message', (event: MessageEvent<ToColl>) => this.receive(event.data));
    try {
      const saved = vscode.getState() as { view?: 'list' | 'table' } | undefined;
      if (saved?.view === 'table') this.view = 'table';
    } catch {
      /* no saved state */
    }
    post({ type: 'ready' });
  }

  private receive(m: ToColl): void {
    switch (m.type) {
      case 'init':
        this.init = m.init;
        this.docs = [];
        this.count = undefined;
        this.editing.clear();
        this.expanded.clear();
        this.inserting = false;
        this.showIndexes = false;
        this.filter.value = this.sort.value = this.projection.value = '';
        this.query = { filter: '', sort: '', projection: '', skip: 0 };
        this.notice.textContent = '';
        this.header();
        this.render();
        break;
      case 'page': {
        const sameFilter = m.query.filter === this.query.filter;
        this.query = m.query;
        this.docs = m.docs;
        this.more = m.more;
        this.ms = m.ms;
        if (!sameFilter) this.count = undefined;
        this.editing.clear();
        this.expanded.clear();
        this.render();
        break;
      }
      case 'count':
        if (m.query.filter === this.query.filter) {
          this.count = { count: m.count, estimated: m.estimated };
          this.renderStatus();
        }
        break;
      case 'indexes':
        this.indexes = m.indexes;
        this.render();
        break;
      case 'busy':
        this.busy = m.busy;
        this.app.classList.toggle('dbx-rk-busy', m.busy);
        this.app.setAttribute('aria-busy', String(m.busy));
        break;
      case 'error':
        this.say(m.message, true);
        break;
      case 'notice':
        this.say(m.message, false);
        break;
      case 'saved':
        this.editing.clear();
        if (m.id === null) this.inserting = false;
        break;
    }
  }

  private say(text: string, error: boolean): void {
    this.notice.textContent = text;
    this.notice.className = `dbx-rk-notice${error ? ' dbx-rk-error' : ''}`;
    this.notice.setAttribute('role', error ? 'alert' : 'status');
  }

  private header(): void {
    const { init } = this;
    if (!init) return;
    this.title.replaceChildren(el('b', '', `${init.db}.${init.coll}`));
    if (init.isView) this.title.append(el('span', 'dbx-badge', t('view')));
    if (init.environment) this.title.append(el('span', 'dbx-badge', init.environment));
    this.title.append(el('span', '', `${init.connection}${init.version ? ` · MongoDB ${init.version}` : ''}${init.readOnly ? t(' · read only') : ''}`));
    const writable = !init.readOnly && !init.isView;
    this.insertButton.hidden = !writable;
    this.indexButton.hidden = init.isView;
  }

  private find(skip: number): void {
    this.say('', false);
    post({ type: 'query', query: { filter: this.filter.value.trim(), sort: this.sort.value.trim(), projection: this.projection.value.trim(), skip: Math.max(0, skip) } });
  }

  private toggleView(): void {
    this.view = this.view === 'list' ? 'table' : 'list';
    try {
      vscode.setState({ view: this.view });
    } catch {
      /* the choice is only not remembered */
    }
    this.expanded.clear();
    this.render();
  }

  private toggleInsert(): void {
    this.inserting = !this.inserting;
    this.render();
  }

  private toggleIndexes(): void {
    this.showIndexes = !this.showIndexes;
    if (this.showIndexes) post({ type: 'indexes' });
    this.render();
  }

  // ---- drawing ----

  private render(): void {
    const { init } = this;
    if (!init) return;
    const writable = !init.readOnly && !init.isView;
    this.viewButton.querySelector('.dbx-tool-label')!.textContent = this.view === 'list' ? 'Table' : 'List';
    this.viewButton.title = this.view === 'list' ? t('Show the documents as a table of their fields') : t('Show the documents as a list');
    this.viewButton.setAttribute('aria-label', this.viewButton.title);
    this.viewButton.setAttribute('aria-pressed', String(this.view === 'table'));
    this.indexButton.setAttribute('aria-pressed', String(this.showIndexes));
    this.insertButton.setAttribute('aria-pressed', String(this.inserting));
    this.content.replaceChildren();
    if (this.inserting && writable) this.content.append(this.insertForm());
    if (this.showIndexes && !init.isView) this.content.append(this.indexSection(writable));
    if (this.docs.length === 0) this.content.append(el('p', 'dbx-rk-empty', this.query.skip > 0 ? t('No documents on this page.') : t('No documents match.')));
    else if (this.view === 'list') this.docs.forEach((doc, i) => this.content.append(this.card(doc, i, writable)));
    else this.content.append(this.table(writable));
    this.renderStatus();
  }

  private renderStatus(): void {
    const size = this.init?.pageSize ?? 50;
    const from = this.query.skip + 1;
    const to = this.query.skip + this.docs.length;
    this.status.replaceChildren();
    const prev = button('chevron-left', '', 'Previous page', () => this.find(this.query.skip - size), 'prev');
    const next = button('chevron-right', '', 'Next page', () => this.find(this.query.skip + size), 'next');
    prev.disabled = this.query.skip === 0;
    next.disabled = !this.more;
    const total = this.count ? `${this.count.estimated ? '~' : ''}${fmt(this.count.count)}` : '…';
    const range = this.docs.length === 0 ? t('No documents') : `${fmt(from)}–${fmt(to)} of ${total}`;
    const text = el('span', 'dbx-mg-range', range);
    text.setAttribute('role', 'status');
    this.status.append(prev, next, text, el('span', 'dbx-mg-ms', this.ms > 0 ? `${fmt(this.ms)} ms` : ''));
  }

  private card(doc: DocRow, index: number, writable: boolean): HTMLElement {
    const box = el('div', 'dbx-mg-doc');
    box.dataset.index = String(index);
    const head = el('div', 'dbx-mg-doc-head');
    head.append(el('span', 'dbx-mg-id', doc.idText));
    const actions = el('div', 'dbx-rk-actions');
    const editing = this.editing.has(index);
    if (!editing) {
      if (writable) actions.append(button('edit', '', 'Change this document', () => this.startEdit(index), 'edit-doc'));
      actions.append(button('copy', '', 'Copy the document', () => post({ type: 'copy', text: doc.text, what: t('The document') }), 'copy-doc'));
      if (writable) {
        actions.append(
          button('files', '', 'Duplicate: insert a copy with a new _id', () => post({ type: 'duplicate', text: doc.text }), 'duplicate-doc'),
          button('trash', '', 'Delete this document', () => post({ type: 'delete', id: doc.id, idText: doc.idText }), 'delete-doc'),
        );
      }
    }
    head.append(actions);
    box.append(head);
    if (!editing) {
      const pre = el('pre', 'dbx-mg-pre', doc.text);
      pre.setAttribute('tabindex', '0');
      box.append(pre);
      return box;
    }
    const original = this.editing.get(index) ?? doc.text;
    const area = el('textarea', 'dbx-rk-text dbx-mg-edit');
    area.spellcheck = false;
    area.value = doc.text;
    area.rows = Math.min(24, Math.max(4, doc.text.split('\n').length + 1));
    area.setAttribute('aria-label', t('Document {0}', doc.idText));
    const save = (): void => post({ type: 'save', id: doc.id, original, edited: area.value });
    const cancel = (): void => {
      this.editing.delete(index);
      this.render();
    };
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
    });
    const row = el('div', 'dbx-rk-actions');
    row.append(button('check', 'Save', 'Write the fields that changed (Ctrl+Enter)', save, 'save-doc'), button('close', 'Cancel', 'Stop editing (Esc)', cancel, 'cancel-doc'));
    box.append(area, row, el('div', 'dbx-mg-hint', t('Only the fields you change are written. The _id cannot be changed.')));
    queueMicrotask(() => area.focus());
    return box;
  }

  private startEdit(index: number): void {
    const doc = this.docs[index];
    if (!doc) return;
    this.editing.set(index, doc.text);
    this.render();
  }

  private table(writable: boolean): HTMLElement {
    const columns: string[] = [];
    const seen = new Set<string>();
    for (const d of this.docs) {
      for (const f of d.fields) {
        if (!seen.has(f.k) && columns.length < MAX_COLUMNS) {
          seen.add(f.k);
          columns.push(f.k);
        }
      }
    }
    const wrap = el('div', 'dbx-mg-tablewrap');
    const table = el('table', 'dbx-rk-table dbx-mg-table');
    table.setAttribute('aria-label', t('Documents'));
    const thead = el('thead');
    const head = el('tr');
    for (const c of columns) head.append(el('th', '', c));
    thead.append(head);
    const tbody = el('tbody');
    this.docs.forEach((doc, i) => {
      const tr = el('tr', `dbx-mg-row${this.expanded.has(i) ? ' dbx-mg-open' : ''}`);
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', String(this.expanded.has(i)));
      const toggle = (): void => {
        if (this.expanded.has(i)) this.expanded.delete(i);
        else this.expanded.add(i);
        this.render();
      };
      tr.addEventListener('click', toggle);
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle();
        }
      });
      const byName = new Map(doc.fields.map((f) => [f.k, f]));
      for (const c of columns) {
        const f = byName.get(c);
        const td = el('td', f && f.t !== 'string' ? 'dbx-mg-typed' : '', f?.v ?? '');
        if (f) td.title = f.t;
        tr.append(td);
      }
      tbody.append(tr);
      if (this.expanded.has(i)) {
        const detail = el('tr', 'dbx-mg-detail');
        const td = el('td');
        td.colSpan = Math.max(1, columns.length);
        td.append(this.card(doc, i, writable));
        detail.append(td);
        tbody.append(detail);
      }
    });
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  private insertForm(): HTMLElement {
    const box = el('div', 'dbx-mg-insert');
    const area = el('textarea', 'dbx-rk-text dbx-mg-edit');
    area.spellcheck = false;
    area.rows = 8;
    area.value = '{\n  \n}';
    area.setAttribute('aria-label', t('New document'));
    const send = (): void => post({ type: 'insert', text: area.value });
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.toggleInsert();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
    });
    const row = el('div', 'dbx-rk-actions');
    row.append(button('check', 'Insert', 'Insert the document (Ctrl+Enter)', send, 'insert-submit'), button('close', 'Cancel', 'Close the form (Esc)', () => this.toggleInsert(), 'insert-cancel'));
    box.append(el('div', 'dbx-mg-hint', t('A document, or several one after the other, or a list. Without an _id one is made. Types: ObjectId("…"), ISODate("…"), NumberLong("…"), UUID("…"), /regex/i.')), area, row);
    queueMicrotask(() => {
      area.focus();
      area.setSelectionRange(4, 4);
    });
    return box;
  }

  private indexSection(writable: boolean): HTMLElement {
    const box = el('div', 'dbx-mg-indexes');
    box.append(el('h3', 'dbx-mg-h', t('Indexes')));
    const table = el('table', 'dbx-rk-table');
    table.setAttribute('aria-label', t('Indexes'));
    const head = el('tr');
    for (const c of ['Name', 'Keys', 'Properties']) head.append(el('th', '', t(c)));
    head.append(el('th', 'dbx-rk-actcol', ''));
    const thead = el('thead');
    thead.append(head);
    const tbody = el('tbody');
    for (const i of this.indexes) {
      const tr = el('tr');
      const props = [i.unique ? 'unique' : '', i.sparse ? 'sparse' : '', i.partial ? 'partial' : '', i.ttl !== undefined ? t('expires after {0} s', fmt(i.ttl)) : ''].filter(Boolean).join(' · ');
      for (const t of [i.name, i.keys, props]) tr.append(el('td', '', t));
      const td = el('td', 'dbx-rk-actcol');
      if (writable && i.name !== '_id_') td.append(button('trash', '', `Drop the index ${i.name}`, () => post({ type: 'dropIndex', name: i.name }), 'drop-index'));
      tr.append(td);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    box.append(table);
    if (writable) {
      const keys = field('{ field: 1 }', 'Keys of the new index', 'dbx-mg-keys');
      const options = field('{ unique: true }   (optional)', 'Options of the new index', 'dbx-mg-options');
      const create = (): void => post({ type: 'createIndex', keys: keys.value.trim(), options: options.value.trim() });
      for (const input of [keys, options]) input.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && create());
      const row = el('div', 'dbx-mg-newindex');
      row.append(keys, options, button('add', 'Create index', 'Create the index', create, 'create-index'));
      box.append(row);
    }
    return box;
  }
}

new CollPage();
