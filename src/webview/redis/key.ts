// The Redis key viewer: one key in a tab, whatever its type. A string is a text box, the others are a table of rows with a button to change or delete each
// and a form to add one; the page keeps the rows it has been sent (more are asked for) and filters them. Everything that changes the server is a message to
// the host, which checks the connection's safety settings and asks before it does. Only classes are used for colours, so the page follows the DBX theme.
import '../table/table.css';
import './redis.css';
import { followTheme } from '../theme.ts';
import { formatBytes, formatTtl } from '../../redis/format.ts';
import type { Cell, FromKey, KeyBody, KeyHead, KeyInit, KeyOp, ToKey } from '../../redis/protocol.ts';
import { el, fmt, prettyText, tool } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromKey): void => vscode.postMessage(message);

type Rows = Exclude<KeyBody, { type: 'string' | 'none' | 'unsupported' }>;

const field = (placeholder: string, label: string, className = ''): HTMLInputElement => {
  const input = el('input', `dbx-rk-input ${className}`.trim());
  input.type = 'text';
  input.placeholder = t(placeholder);
  input.setAttribute('aria-label', t(label));
  input.spellcheck = false;
  return input;
};

const button = (iconName: string, label: string, title: string, onClick: () => void, action = ''): HTMLButtonElement => {
  const b = tool(iconName, label, title, action || label.toLowerCase().replace(/\W+/g, '-') || iconName);
  b.addEventListener('click', onClick);
  return b;
};

/** What a cell says: the text, or the escaped bytes of a value that is not text (marked, and not editable). */
const cellNode = (c: Cell, className = ''): HTMLElement => {
  const node = el('span', `dbx-rk-cell ${c.b ? 'dbx-rk-bin' : ''} ${className}`.trim(), c.t.length > 2000 ? `${c.t.slice(0, 2000)}…` : c.t);
  if (c.b) node.title = t('Not text: shown as bytes');
  else if (c.t.length > 2000) node.title = t('{0} characters; the first 2,000 are shown', fmt(c.t.length));
  return node;
};

class KeyPage {
  private init: KeyInit | undefined;
  private head: KeyHead | undefined;
  private body: KeyBody | undefined;
  private query = '';
  private readonly app = document.getElementById('app') as HTMLElement;
  private readonly bar = el('div', 'dbx-toolbar');
  private readonly title = el('div', 'dbx-title');
  private readonly meta = el('div', 'dbx-rk-meta');
  private readonly notice = el('div', 'dbx-rk-notice');
  private readonly content = el('div', 'dbx-rk-body');
  private readonly status = el('div', 'dbx-rk-status');
  private readonly search = field('Filter the rows shown', 'Filter rows', 'dbx-rk-search');
  private busy = false;

  constructor() {
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', t('Key'));
    this.search.addEventListener('input', () => {
      this.query = this.search.value.toLowerCase();
      this.renderBody();
    });
    this.bar.append(
      button('refresh', 'Refresh', 'Read the key again (F5)', () => post({ type: 'refresh' }), 'refresh'),
      button('copy', 'Copy name', 'Copy the name of the key', () => post({ type: 'copy', text: this.head?.key ?? '', what: 'The key name' }), 'copy-name'),
      button('edit', 'Rename', 'Give the key another name', () => post({ type: 'rename' }), 'rename'),
      button('files', 'Duplicate', 'Copy the key, with its expiry, to a new name', () => post({ type: 'duplicate' }), 'duplicate'),
      button('trash', 'Delete', 'Delete the key', () => post({ type: 'delete' }), 'delete'),
      el('div', 'dbx-sep'),
      button('terminal', 'Console', 'Open a console for this database', () => post({ type: 'console' }), 'console'),
      this.search,
      this.title,
    );
    this.app.append(this.bar, this.meta, this.notice, this.content, this.status);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'F5') {
        e.preventDefault();
        post({ type: 'refresh' });
      }
    });
    window.addEventListener('message', (event: MessageEvent<ToKey>) => this.receive(event.data));
    post({ type: 'ready' });
  }

  private receive(m: ToKey): void {
    switch (m.type) {
      case 'init':
        this.init = m.init;
        this.head = m.init.head;
        this.body = m.init.body;
        this.notice.textContent = '';
        this.render();
        break;
      case 'append':
        if (this.body && m.body.type === this.body.type && 'rows' in this.body && 'rows' in m.body) {
          const next = { ...this.body, rows: [...(this.body.rows as unknown[]), ...(m.body.rows as unknown[])], more: m.body.more } as KeyBody;
          this.body = next;
          this.renderBody();
        }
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
    }
  }

  private say(text: string, error: boolean): void {
    this.notice.textContent = text;
    this.notice.className = `dbx-rk-notice${error ? ' dbx-rk-error' : ''}`;
    this.notice.setAttribute('role', error ? 'alert' : 'status');
  }

  private render(): void {
    const { init, head } = this;
    if (!init || !head) return;
    this.title.replaceChildren(el('b', '', head.key), el('span', 'dbx-badge', head.type));
    if (init.environment) this.title.append(el('span', 'dbx-badge', init.environment));
    this.title.append(el('span', '', `${init.connection} · db${init.db}${init.readOnly ? t(' · read only') : ''}`));
    this.renderMeta();
    this.renderBody();
  }

  private renderMeta(): void {
    const { head, init } = this;
    if (!head || !init) return;
    this.meta.replaceChildren();
    if (head.type === 'none') return;
    const facts = [
      head.length === undefined ? undefined : `${fmt(head.length)} ${head.type === 'string' ? 'bytes' : head.type === 'hash' ? 'fields' : head.type === 'stream' ? 'entries' : head.type === 'set' || head.type === 'zset' ? 'members' : 'items'}`,
      head.encoding,
      head.memory === undefined ? undefined : `${formatBytes(head.memory)} in memory`,
    ].filter(Boolean);
    this.meta.append(el('span', '', facts.join(' · ')));
    const ttl = field('90s, 5m, 2h, 3d', 'Time to live', 'dbx-rk-ttl');
    ttl.value = '';
    const set = button('', 'Set', 'Make the key expire after this time', () => post({ type: 'ttl', text: ttl.value.trim() }), 'ttl-set');
    const persist = button('', 'Remove', 'Take the expiry off: the key stays until it is deleted', () => post({ type: 'ttl', text: '' }), 'ttl-persist');
    set.disabled = persist.disabled = init.readOnly;
    ttl.disabled = init.readOnly;
    this.meta.append(el('span', 'dbx-rk-expiry', head.ttl >= 0 ? t('Expires in {0}', formatTtl(head.ttl)) : t('No expiry')), ttl, set);
    if (head.ttl >= 0) this.meta.append(persist);
  }

  private renderBody(): void {
    const { body, init } = this;
    if (!body || !init) return;
    this.content.replaceChildren();
    this.status.textContent = '';
    this.search.hidden = body.type === 'string' || body.type === 'none' || body.type === 'unsupported';
    switch (body.type) {
      case 'none':
        this.content.append(el('p', 'dbx-rk-empty', t('This key does not exist (it may have expired or been deleted).')));
        return;
      case 'unsupported':
        this.content.append(el('p', 'dbx-rk-empty', t('This key is of type "{0}", which has no viewer here. Use the console to read it.', body.what)));
        return;
      case 'string':
        this.renderString(body);
        return;
      default:
        this.renderRows(body);
    }
  }

  // ---- a string ----

  private renderString(body: Extract<KeyBody, { type: 'string' }>): void {
    const readOnly = this.init?.readOnly || body.truncated;
    const area = el('textarea', 'dbx-rk-text');
    area.spellcheck = false;
    area.setAttribute('aria-label', t('Value of {0}', this.head?.key ?? ''));
    area.value = body.cell.t;
    area.readOnly = readOnly || body.cell.b;
    const actions = el('div', 'dbx-rk-actions');
    if (!readOnly) {
      const save = button('save', 'Save', 'Write this value (the expiry is kept)', () => post({ type: 'op', op: { op: 'setString', text: area.value } }), 'save');
      save.disabled = body.cell.b;
      actions.append(save);
      if (body.cell.b) actions.append(button('edit', 'Replace with text', 'The value is not text: write a new one over it', () => {
        area.readOnly = false;
        area.value = '';
        save.disabled = false;
        area.focus();
      }, 'replace'));
    }
    actions.append(
      button('json', 'Format', 'Indent the value if it is JSON or XML', () => (area.value = prettyText(area.value)), 'format'),
      button('fold', 'Minify', 'Take the indentation off JSON', () => {
        try {
          area.value = JSON.stringify(JSON.parse(area.value));
        } catch {
          this.say(t('The value is not JSON.'), true);
        }
      }, 'minify'),
      button('copy', 'Copy', 'Copy the value', () => post({ type: 'copy', text: area.value, what: 'The value' }), 'copy-value'),
    );
    if (body.cell.b) this.say(t('The value is not text: the bytes are shown as \\xNN. Replace it to edit.'), false);
    if (body.truncated) this.say(t('The value is {0}: only the first {1} are shown, and it cannot be saved from here.', formatBytes(body.size), formatBytes(1_048_576)), false);
    this.content.append(actions, area);
    this.status.textContent = t('{0} bytes', fmt(body.size));
  }

  // ---- the others ----

  private renderRows(body: Rows): void {
    const readOnly = this.init?.readOnly ?? true;
    if (!readOnly) this.content.append(this.addForm(body.type));
    const table = el('table', 'dbx-rk-table');
    table.setAttribute('aria-label', `Contents of ${this.head?.key}`);
    const head = el('tr');
    const cols = (body.type === 'hash' ? ['Field', 'Value'] : body.type === 'list' ? ['#', 'Value'] : body.type === 'set' ? ['Member'] : body.type === 'zset' ? ['Member', 'Score'] : ['Id', 'Fields']).map((c) => t(c));
    for (const c of cols) head.append(el('th', '', c));
    head.append(el('th', 'dbx-rk-actcol', ''));
    const thead = el('thead');
    thead.append(head);
    table.append(thead);
    const tbody = el('tbody');
    const match = (text: string): boolean => this.query === '' || text.toLowerCase().includes(this.query);
    let shown = 0;
    const add = (cells: HTMLElement[], actions: HTMLElement[]): void => {
      const tr = el('tr');
      for (const c of cells) {
        const td = el('td');
        td.append(c);
        tr.append(td);
      }
      const td = el('td', 'dbx-rk-actcol');
      td.append(...actions);
      tr.append(td);
      tbody.append(tr);
      shown++;
    };
    const edit = (what: string, current: string, send: (value: string) => KeyOp): HTMLButtonElement => {
      const b = button('edit', '', `Change ${what}`, () => {
        const row = b.closest('tr');
        const cell = row?.querySelector('.dbx-rk-edit-target');
        if (!row || !cell) return;
        const input = el('textarea', 'dbx-rk-inline');
        input.value = current;
        input.rows = Math.min(6, Math.max(1, current.split('\n').length));
        const save = button('check', '', 'Save', () => post({ type: 'op', op: send(input.value) }), 'save-row');
        const cancel = button('close', '', 'Cancel', () => this.renderBody(), 'cancel-row');
        cell.replaceChildren(input);
        b.parentElement?.replaceChildren(save, cancel);
        input.focus();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') this.renderBody();
          else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) post({ type: 'op', op: send(input.value) });
        });
      }, 'edit-row');
      b.disabled = readOnly;
      return b;
    };
    const del = (what: string, op: KeyOp): HTMLButtonElement => {
      const b = button('trash', '', `Delete ${what}`, () => post({ type: 'op', op }), 'delete-row');
      b.disabled = readOnly;
      return b;
    };
    const target = (c: Cell): HTMLElement => {
      const span = el('span', 'dbx-rk-edit-target');
      span.append(cellNode(c));
      return span;
    };
    switch (body.type) {
      case 'hash':
        for (const r of body.rows) {
          if (!match(r.field.t) && !match(r.value.t)) continue;
          const change = edit('the value', r.value.t, (value) => ({ op: 'hset', field: { hex: r.field.h }, value }));
          if (r.value.b) change.disabled = true;
          add([cellNode(r.field), target(r.value)], [change, del('the field', { op: 'hdel', hex: r.field.h })]);
        }
        break;
      case 'list':
        for (const r of body.rows) {
          if (!match(r.value.t)) continue;
          const change = edit('the item', r.value.t, (value) => ({ op: 'lset', index: r.index, value }));
          if (r.value.b) change.disabled = true;
          add([el('span', 'dbx-rk-index', String(r.index)), target(r.value)], [change, del('the item', { op: 'ldel', index: r.index })]);
        }
        break;
      case 'set':
        for (const r of body.rows) if (match(r.member.t)) add([cellNode(r.member)], [del('the member', { op: 'srem', hex: r.member.h })]);
        break;
      case 'zset':
        for (const r of body.rows) if (match(r.member.t) || match(r.score)) {
          const score = el('span', 'dbx-rk-edit-target dbx-rk-num', r.score);
          add([cellNode(r.member), score], [edit('the score', r.score, (value) => ({ op: 'zadd', member: { hex: r.member.h }, score: value })), del('the member', { op: 'zrem', hex: r.member.h })]);
        }
        break;
      case 'stream':
        for (const r of body.rows) {
          const fields = r.fields.map((f) => `${f.name.t}=${f.value.t}`).join(' ');
          if (!match(r.id) && !match(fields)) continue;
          const holder = el('span', 'dbx-rk-fields');
          for (const f of r.fields) holder.append(el('span', 'dbx-rk-pair', `${f.name.t}=${f.value.t}`), ' ');
          add([el('span', 'dbx-rk-index', r.id), holder], [del('the entry', { op: 'xdel', id: r.id })]);
        }
        break;
    }
    table.append(tbody);
    this.content.append(table);
    if (shown === 0) this.content.append(el('p', 'dbx-rk-empty', this.query ? t('No row matches the filter.') : t('Nothing here.')));
    if (body.more) {
      this.content.append(button('chevron-down', 'Load more', 'Read the next rows', () => post({ type: 'more' }), 'more'));
    }
    this.status.textContent = t('{0} loaded', fmt(body.rows.length)) + (this.head?.length !== undefined ? ` ${t('of {0}', fmt(this.head.length))}` : '') + (this.query ? ` · ${t('{0} match', fmt(shown))}` : '');
  }

  private addForm(type: Rows['type']): HTMLElement {
    const form = el('form', 'dbx-rk-add');
    form.setAttribute('aria-label', t('Add a row'));
    const submit = (op: KeyOp | undefined): void => {
      if (op) post({ type: 'op', op });
    };
    const add = button('add', 'Add', 'Add it to the key', () => form.requestSubmit(), 'add');
    add.type = 'submit';
    switch (type) {
      case 'hash': {
        const f = field('field', 'New field');
        const v = field('value', 'Its value');
        form.append(f, v, add);
        form.addEventListener('submit', (e) => (e.preventDefault(), submit({ op: 'hset', field: { text: f.value }, value: v.value })));
        break;
      }
      case 'list': {
        const v = field('item', 'New item');
        const left = button('arrow-up', 'Push first', 'Add it at the start of the list', () => submit({ op: 'lpush', value: v.value }), 'lpush');
        const right = button('arrow-down', 'Push last', 'Add it at the end of the list', () => submit({ op: 'rpush', value: v.value }), 'rpush');
        form.append(v, left, right);
        form.addEventListener('submit', (e) => e.preventDefault());
        break;
      }
      case 'set': {
        const v = field('member', 'New member');
        form.append(v, add);
        form.addEventListener('submit', (e) => (e.preventDefault(), submit({ op: 'sadd', value: v.value })));
        break;
      }
      case 'zset': {
        const m = field('member', 'New member');
        const s = field('score', 'Its score', 'dbx-rk-score');
        form.append(m, s, add);
        form.addEventListener('submit', (e) => (e.preventDefault(), submit({ op: 'zadd', member: { text: m.value }, score: s.value })));
        break;
      }
      case 'stream': {
        const f = el('textarea', 'dbx-rk-input dbx-rk-pairs');
        f.placeholder = t('one field per line: name=value');
        f.rows = 2;
        f.setAttribute('aria-label', t('Fields of the new entry'));
        form.append(f, add);
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const fields = f.value.split('\n').filter((l) => l.trim() !== '').map((line) => {
            const at = line.indexOf('=');
            return at < 0 ? { name: line.trim(), value: '' } : { name: line.slice(0, at).trim(), value: line.slice(at + 1) };
          });
          submit({ op: 'xadd', fields });
        });
        break;
      }
    }
    return form;
  }
}

new KeyPage();
