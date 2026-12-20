// The table designer's page: a form for the columns, keys, constraints and indexes of one table, and the SQL that would turn the
// table in the database into the one in the form. The host owns the table being designed: this page sends the whole copy back
// whenever the person changes something and shows the plan the host works out from it.
import '../table/table.css';
import './designer.css';
import { followTheme } from '../theme.ts';
import { addCheck, addColumn, addForeignKey, addIndex, addUnique, foldName, moveColumn, removeColumn, renameColumn, renameNewTable, setInPrimaryKey } from '../../ddl/design.ts';
import type { DesignerInit, HostMessage, PageMessage, PlanView } from '../../ddl/designerProtocol.ts';
import type { ColumnDef, ForeignKeyDef, IndexDef, KeyColumn, RefAction, TableDef } from '../../ddl/model.ts';
import { canonicalType } from '../../ddl/types.ts';
import { dialectInfo, type Dialect } from '../../sql/dialect.ts';
import { el, environmentBadge, icon, tool } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: PageMessage): void => vscode.postMessage(message);

/** How long after the last change the copy is sent to the host. */
const SEND_DELAY_MS = 60;

/** The longest the form waits for a mouse button to come up before it is drawn again. */
const PRESS_LIMIT_MS = 1000;

// What a foreign key can do when the row it points to is deleted or updated, by engine (Oracle has no ON UPDATE at all).
const ACTIONS: Record<Dialect, { delete: RefAction[]; update: RefAction[] }> = {
  pg: { delete: ['no action', 'restrict', 'cascade', 'set null', 'set default'], update: ['no action', 'restrict', 'cascade', 'set null', 'set default'] },
  mssql: { delete: ['no action', 'cascade', 'set null', 'set default'], update: ['no action', 'cascade', 'set null', 'set default'] },
  mysql: { delete: ['no action', 'restrict', 'cascade', 'set null'], update: ['no action', 'restrict', 'cascade', 'set null'] },
  sqlite: { delete: ['no action', 'restrict', 'cascade', 'set null', 'set default'], update: ['no action', 'restrict', 'cascade', 'set null', 'set default'] },
  oracle: { delete: ['no action', 'cascade', 'set null'], update: ['no action'] },
};

/** What the form offers, by engine. */
interface Features {
  /** An identity is `always` or `by default` (PostgreSQL, Oracle); the others have one kind. */
  identityModes: boolean;
  /** A column that is in the table can become an identity or stop being one. */
  identityChangeable: boolean;
  /** What the engine calls an identity column, for the tooltips. */
  identityName: string;
  includes: boolean;
  filters: boolean;
  comments: boolean;
  /** A primary key has a name of its own (a MySQL one is always called PRIMARY). */
  namedKey: boolean;
}
const FEATURES: Record<Dialect, Features> = {
  pg: { identityModes: true, identityChangeable: true, identityName: 'identity', includes: true, filters: true, comments: true, namedKey: true },
  mssql: { identityModes: false, identityChangeable: false, identityName: 'IDENTITY', includes: true, filters: true, comments: true, namedKey: true },
  mysql: { identityModes: false, identityChangeable: true, identityName: 'AUTO_INCREMENT', includes: false, filters: false, comments: true, namedKey: false },
  sqlite: { identityModes: false, identityChangeable: true, identityName: 'AUTOINCREMENT', includes: false, filters: true, comments: false, namedKey: true },
  oracle: { identityModes: true, identityChangeable: true, identityName: 'identity', includes: false, filters: false, comments: true, namedKey: true },
};

interface InputOptions {
  /** `input` (every keystroke, the default) or `change` (when the field is left or Enter is pressed). */
  on?: 'input' | 'change';
  list?: string;
  disabled?: boolean;
  code?: boolean;
  title?: string;
  placeholder?: string;
}

const parseList = (text: string): string[] =>
  text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');

const parseKeyColumns = (text: string): KeyColumn[] =>
  parseList(text).map((part) => {
    const desc = /\s+desc$/i.test(part);
    return { name: part.replace(/\s+(asc|desc)$/i, ''), ...(desc ? { desc: true } : {}) };
  });

const formatKeyColumns = (columns: readonly KeyColumn[]): string => columns.map((c) => `${c.name}${c.desc ? ' desc' : ''}`).join(', ');

class Designer {
  private init: DesignerInit | undefined;
  private model!: TableDef;
  private plan: PlanView = { steps: [], problems: [], script: '' };
  private failure: { message: string; step?: number } | undefined;
  private notice: string | undefined;
  /** Something the person did that was not accepted, said for a few seconds. */
  private flashText: string | undefined;
  private flashTimer: number | undefined;
  private busy = false;
  /** An edit was sent and the plan for it has not come back: what is shown is about an older copy. */
  private waiting = false;
  private sendTimer: number | undefined;
  private renderTimer: number | undefined;
  /** The form is to be drawn again, and what is to be done once it has been. */
  private drawWanted = false;
  private afterDraw: (() => void) | undefined;
  /** When a mouse button went down, while it is still down. */
  private pressedAt: number | undefined;
  private readonly refColumns = new Map<string, string[]>();
  private readonly toolbar = el('div', 'dbx-toolbar');
  private readonly banner = el('div', 'dbx-banner dd-multi');
  private readonly body = el('div', 'dd-body');
  private readonly apply = tool('check', 'Apply', 'Run the changes in one transaction (Ctrl+S)', 'apply');
  private readonly reload = tool('refresh', 'Reload', 'Read the table again from the database, throwing the changes away', 'reload');
  private readonly copy = tool('copy', 'Copy SQL', 'Copy the SQL to the clipboard', 'copy');
  private readonly open = tool('go-to-file', 'Open SQL', 'Open the SQL in an editor', 'openSql');
  private readonly title = el('div', 'dbx-title');
  /** What a screen reader is told as the plan changes (the SQL below the form is not read out while it is typed). */
  private readonly live = el('div', 'dd-sr');

  constructor(root: HTMLElement) {
    this.toolbar.setAttribute('role', 'toolbar');
    this.toolbar.setAttribute('aria-label', t('Table designer'));
    this.live.setAttribute('role', 'status');
    this.live.setAttribute('aria-live', 'polite');
    this.apply.classList.add('dbx-primary');
    this.apply.style.marginTop = '0';
    this.apply.addEventListener('click', () => this.applyNow());
    this.reload.addEventListener('click', () => post({ type: 'reload' }));
    this.copy.addEventListener('click', () => post({ type: 'copy' }));
    this.open.addEventListener('click', () => post({ type: 'openSql' }));
    this.toolbar.append(this.apply, el('span', 'dbx-sep'), this.reload, this.copy, this.open, this.title);
    this.banner.hidden = true;
    root.append(this.toolbar, this.banner, this.body, this.live);
    window.addEventListener('message', (event: MessageEvent<HostMessage>) => this.onMessage(event.data));
    window.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        this.applyNow();
      }
    });
    // A field that is left by clicking commits its change as the button goes down, and the form is drawn again with new buttons: the
    // one that was pressed is gone when the mouse comes up, and its click is lost. So the form waits for the mouse to be released.
    document.addEventListener('pointerdown', () => (this.pressedAt = Date.now()), true);
    const released = (): void => {
      this.pressedAt = undefined;
      if (this.drawWanted) this.renderSoon();
    };
    for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, released, true);
    window.addEventListener('blur', released);
    post({ type: 'ready' });
  }

  private get dialect(): Dialect {
    return this.init?.dialect ?? 'pg';
  }

  private get features(): Features {
    return FEATURES[this.dialect];
  }

  // ---- what the host says -----------------------------------------------------------------------------------------------------------

  private onMessage(m: HostMessage): void {
    switch (m.type) {
      case 'init':
      case 'applied':
        this.init = m.init;
        this.model = structuredClone(m.init.model);
        this.plan = m.plan;
        this.failure = undefined;
        this.waiting = false;
        this.notice = m.type === 'applied' ? t('Applied. The table was read again from the database.') : undefined;
        this.render();
        break;
      case 'plan':
        this.plan = m.plan;
        this.waiting = false;
        this.status();
        break;
      case 'columns':
        this.refColumns.set(m.table, m.columns);
        this.renderSoon();
        break;
      case 'busy':
        this.busy = m.busy;
        this.status();
        break;
      case 'error':
        this.failure = { message: m.message, step: m.step };
        this.status();
        break;
    }
  }

  // ---- what the person does ----------------------------------------------------------------------------------------------------------

  /** The copy changed: tell the host soon (a keystroke is not worth a message of its own), and draw again if the form's shape changed. */
  private edited(structural = false, after?: () => void): void {
    this.waiting = true;
    this.failure = undefined;
    this.notice = undefined;
    this.flashText = undefined;
    window.clearTimeout(this.sendTimer);
    this.sendTimer = window.setTimeout(() => this.flush(), SEND_DELAY_MS);
    if (structural) this.renderSoon(after);
    else this.status();
  }

  /**
   * Draws the form again when what is going on has finished. A field that is left with Tab has not passed the focus on yet when it
   * reports its change: drawn at once, the field the focus is about to go to would be gone, and Tab would do nothing. And a mouse
   * button that is down is let come up first (its click happens before the timer, in the same event), for as long as {@link PRESS_LIMIT_MS}:
   * a button that comes up outside the page is not heard of.
   */
  private renderSoon(after?: () => void): void {
    this.drawWanted = true;
    if (after) this.afterDraw = after;
    this.drawIn(0);
  }

  private drawIn(delay: number): void {
    window.clearTimeout(this.renderTimer);
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = undefined;
      const left = this.pressedAt === undefined ? 0 : PRESS_LIMIT_MS - (Date.now() - this.pressedAt);
      if (left > 0) return this.drawIn(left);
      const afterwards = this.afterDraw;
      this.drawWanted = false;
      this.afterDraw = undefined;
      this.render();
      afterwards?.();
    }, delay);
  }

  private flush(): void {
    if (this.sendTimer === undefined) return;
    window.clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    post({ type: 'edit', model: this.model });
  }

  private applyNow(): void {
    if (this.apply.disabled) return;
    this.flush();
    post({ type: 'apply' });
  }

  // ---- drawing -----------------------------------------------------------------------------------------------------------------------

  private render(): void {
    if (!this.init) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const key = active?.dataset.key;
    const caret = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] : undefined;
    const top = this.body.scrollTop;
    this.body.replaceChildren(this.tableSection(), this.columnsSection(), this.constraintsSection(), this.indexesSection(), this.notesSection(), this.previewSection(), this.datalists());
    this.body.scrollTop = top;
    if (key) {
      const again = this.body.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
      again?.focus();
      if (again instanceof HTMLInputElement && caret) again.setSelectionRange(caret[0], caret[1]);
    }
    this.status();
  }

  /** What changes with every plan: the toolbar, the banner and the SQL; the form is left alone. */
  private status(): void {
    if (!this.init) return;
    const changes = this.plan.steps.length;
    const ok = !this.busy && !this.waiting && !this.init.readOnly && this.plan.problems.length === 0 && changes > 0;
    this.apply.disabled = !ok;
    this.apply.title = this.init.readOnly ?? (this.plan.problems.length > 0 ? t('Fix what the form says is wrong first') : changes === 0 ? t('There is nothing to apply') : t('Run the changes in one transaction (Ctrl+S)'));
    this.copy.disabled = this.open.disabled = changes === 0;
    this.title.replaceChildren(el('b', '', `${this.init.schema}.${this.model.name || '…'}`), el('span', 'dbx-badge', this.init.original ? (changes > 0 ? (changes === 1 ? t('1 statement') : t('{0} statements', changes)) : t('no changes')) : t('new table')));
    const env = environmentBadge(this.init.tag);
    if (env) this.title.append(env);
    this.toolbar.dataset.env = this.init.tag?.color ?? '';
    this.drawBanner();
    // (what the banner says is told by it; with no banner, how many statements the form now makes)
    if (this.banner.hidden) this.announce(this.init.original ? (changes > 0 ? t('{0} {1} to apply', changes, t(changes === 1 ? 'statement' : 'statements')) : t('No changes')) : changes > 0 ? t('Ready to create the table') : '');
    const steps = this.body.querySelector<HTMLElement>('.dd-steps');
    if (steps) this.drawSteps(steps);
    for (const row of this.body.querySelectorAll<HTMLElement>('tr[data-column]')) {
      const column = this.model.columns[Number(row.dataset.column)];
      if (column) row.className = this.mark(column);
    }
  }

  /** Says that something was not accepted. */
  private flash(text: string): void {
    this.flashText = text;
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.flashText = undefined;
      this.drawBanner();
    }, 6000);
  }

  private drawBanner(): void {
    const lines: string[] = [];
    let kind = 'dd-banner-warning';
    let symbol = 'warning';
    if (this.flashText) lines.push(this.flashText);
    if (this.failure) {
      kind = 'dd-banner-error';
      symbol = 'error';
      const step = this.failure.step !== undefined ? this.plan.steps[this.failure.step] : undefined;
      lines.push(t('The server refused{0}: {1}', step ? ` (${t(step.note).toLowerCase()})` : '', this.failure.message), t('Nothing was changed.'));
    } else if (this.plan.problems.length > 0) lines.push(...this.plan.problems);
    else if (this.init?.readOnly) lines.push(this.init.readOnly);
    else if (this.notice) {
      kind = 'dd-banner-ok';
      symbol = 'pass';
      lines.push(this.notice);
    }
    this.banner.hidden = lines.length === 0;
    this.banner.className = `dbx-banner dd-multi ${kind}`;
    if (lines.length === 0) return;
    const list = el('ul', 'dd-problems');
    for (const line of lines) list.append(el('li', '', t(line)));
    this.banner.replaceChildren(icon(symbol), list);
    this.announce(lines.join(' '));
  }

  /** Tells a screen reader something, once: the text is only put in when it is not what is there already. */
  private announce(text: string): void {
    if (this.live.textContent !== text) this.live.textContent = text;
  }

  // ---- form pieces -------------------------------------------------------------------------------------------------------------------

  private input(key: string, label: string, value: string, set: (value: string) => void, options: InputOptions = {}): HTMLInputElement {
    const node = el('input', options.code ? 'dd-code' : '');
    node.type = 'text';
    node.value = value;
    node.dataset.key = key;
    node.setAttribute('aria-label', t(label));
    node.spellcheck = false;
    if (options.list) node.setAttribute('list', options.list);
    if (options.disabled) node.disabled = true;
    if (options.title) node.title = t(options.title);
    if (options.placeholder) node.placeholder = t(options.placeholder);
    node.addEventListener(options.on ?? 'input', () => set(node.value));
    return node;
  }

  private checkbox(key: string, label: string, checked: boolean, set: (checked: boolean) => void, disabled = false, title?: string): HTMLInputElement {
    const node = el('input');
    node.type = 'checkbox';
    node.checked = checked;
    node.disabled = disabled;
    node.dataset.key = key;
    node.setAttribute('aria-label', t(label));
    if (title) node.title = t(title);
    node.addEventListener('change', () => set(node.checked));
    return node;
  }

  private select(key: string, label: string, options: readonly (readonly [string, string])[], value: string, set: (value: string) => void, disabled = false, title?: string): HTMLSelectElement {
    const node = el('select');
    node.dataset.key = key;
    node.setAttribute('aria-label', t(label));
    node.disabled = disabled;
    if (title) node.title = t(title);
    for (const [optionValue, text] of options) {
      const option = el('option', '', t(text));
      option.value = optionValue;
      option.selected = optionValue === value;
      node.append(option);
    }
    node.addEventListener('change', () => set(node.value));
    return node;
  }

  private button(iconName: string, label: string, title: string, click: () => void, disabled = false): HTMLButtonElement {
    const node = tool(iconName, label, title, label || title);
    node.disabled = disabled;
    // A button with a label is named by it (the title says more, as a tooltip); one with only an icon is named by the title.
    if (!label) node.setAttribute('aria-label', t(title));
    node.addEventListener('click', click);
    return node;
  }

  private section(title: string, ...extra: HTMLElement[]): HTMLElement {
    const section = el('section', 'dd-section');
    const heading = el('div', 'dd-heading');
    heading.append(el('h2', '', t(title)), ...extra);
    section.append(heading);
    return section;
  }

  private grid(headers: readonly string[], rows: HTMLElement[], narrow: readonly number[] = [], className = '', label = ''): HTMLElement {
    const table = el('table', `dd-grid ${className}`.trim());
    if (label) table.setAttribute('aria-label', t(label));
    const head = el('tr');
    headers.forEach((text, i) => {
      const cell = el('th', narrow.includes(i) ? 'dd-narrow' : '', t(text));
      // (the column of buttons has no heading to see, and a screen reader says "blank" for it)
      if (text === '') cell.append(el('span', 'dd-sr', t('Actions')));
      head.append(cell);
    });
    const thead = el('thead');
    thead.append(head);
    const tbody = el('tbody');
    tbody.append(...rows);
    table.append(thead, tbody);
    return table;
  }

  private cell(child: HTMLElement | string, narrow = false, className = ''): HTMLElement {
    const cell = el('td', `${narrow ? 'dd-narrow ' : ''}${className}`.trim());
    cell.append(child);
    return cell;
  }

  // ---- the table ---------------------------------------------------------------------------------------------------------------------

  private tableSection(): HTMLElement {
    const section = this.section('Table');
    const form = el('div', 'dd-table');
    const label = (text: string, forKey: string): HTMLElement => {
      const node = el('label', '', text);
      node.htmlFor = forKey;
      return node;
    };
    // (a table that is not in the database yet takes the names of its key and indexes with it, once the name is settled)
    const isNew = !this.init?.original;
    const name = this.input('table:name', 'Table name', this.model.name, (value) => {
      if (isNew) renameNewTable(this.model, value);
      else this.model.name = value;
      this.edited(isNew);
    }, { on: isNew ? 'change' : 'input' });
    name.id = 'table:name';
    const comment = this.input('table:comment', 'Table comment', this.model.comment ?? '', (value) => {
      if (value === '') delete this.model.comment;
      else this.model.comment = value;
      this.edited();
    });
    comment.id = 'table:comment';
    form.append(label('Name', 'table:name'), name, label('Schema', 'table:schema'), this.input('table:schema', 'Schema', this.model.schema, () => {}, { disabled: true, title: 'A table cannot be moved to another schema here' }), label('Comment', 'table:comment'), comment);
    section.append(form);
    return section;
  }

  // ---- columns -----------------------------------------------------------------------------------------------------------------------

  private modified(column: ColumnDef): boolean {
    const was = this.init?.original?.columns.find((c) => c.name === column.origin);
    if (!was) return false;
    return (
      was.name !== column.name || canonicalType(this.dialect, was.type) !== canonicalType(this.dialect, column.type) || was.nullable !== column.nullable || (was.default ?? '') !== (column.default ?? '') ||
      JSON.stringify(was.identity ?? null) !== JSON.stringify(column.identity ?? null) || (was.comment ?? '') !== (column.comment ?? '') || (was.collation ?? '') !== (column.collation ?? '')
    );
  }

  /** How a row of columns is marked: new, or changed from what the table has. */
  private mark(column: ColumnDef): string {
    return column.origin === undefined ? 'dd-new' : this.modified(column) ? 'dd-changed' : '';
  }

  private columnsSection(): HTMLElement {
    const add = this.button('add', 'Add column', 'Add a column at the end', () => {
      addColumn(this.model, this.dialect);
      this.edited(true, () => {
        // its name is selected, so that typing replaces it
        const name = this.body.querySelector<HTMLInputElement>(`[data-key="col:${this.model.columns.length - 1}:name"]`);
        name?.focus();
        name?.select();
      });
    });
    const section = this.section('Columns', add);
    const features = this.features;
    const rows = this.model.columns.map((column, i) => {
      const row = el('tr', this.mark(column));
      row.dataset.column = String(i);
      const key = (field: string): string => `col:${i}:${field}`;
      const inKey = Boolean(this.model.primaryKey?.columns.some((k) => k.name === column.name));
      const exists = column.origin !== undefined;
      const generated = column.generated !== undefined;
      row.append(
        this.cell(this.input(key('name'), t('Name of column {0}', i + 1), column.name, (value) => {
          const wanted = value.trim();
          const fold = (name: string): string => foldName(this.dialect, name);
          // a name that is empty or is another column's is not taken (the box goes back to what it was): every key, index and check
          // that says a column says it by name
          const refusal = wanted === '' ? t('A column needs a name.') : wanted !== column.name && this.model.columns.some((other) => other !== column && fold(other.name) === fold(wanted)) ? t('There is already a column called "{0}".', wanted) : undefined;
          if (refusal) {
            this.renderSoon(() => {
              this.flash(refusal);
              this.drawBanner();
            });
            return;
          }
          if (wanted === column.name) return;
          renameColumn(this.model, this.dialect, column.name, wanted);
          this.edited(true);
        }, { on: 'change' })),
        this.cell(this.input(key('type'), t('Type of {0}', column.name), generated ? `${column.type}` : column.type, (value) => {
          column.type = value;
          this.edited();
        }, { list: 'dd-types', code: true, disabled: generated, title: generated ? 'The type of a computed column follows its expression' : undefined })),
        this.cell(this.checkbox(key('null'), t('{0} allows NULL', column.name), column.nullable, (checked) => {
          column.nullable = checked;
          this.edited(true);
        }, inKey || Boolean(column.identity), inKey ? 'A key column cannot be NULL' : column.identity ? 'An identity column cannot be NULL' : 'Allow NULL'), true),
        this.cell(this.checkbox(key('key'), t('{0} is in the primary key', column.name), inKey, (checked) => {
          setInPrimaryKey(this.model, this.dialect, column.name, checked);
          this.edited(true);
        }, false, 'In the primary key'), true),
        this.cell(
          generated
            ? el('span', 'dd-readonly', `= ${column.generated!.expr}${column.generated!.stored ? t(' (stored)') : ''}`)
            : this.input(key('default'), t('Default of {0}', column.name), column.default ?? '', (value) => {
                if (value === '') delete column.default;
                else column.default = value;
                this.edited();
              }, { code: true, disabled: Boolean(column.identity), placeholder: column.identity ? 'identity' : '', title: column.identity ? 'An identity column has no default' : undefined }),
        ),
        this.cell(
          this.select(
            key('identity'),
            `Identity of ${column.name}`,
            features.identityModes ? [['', ''], ['always', 'always'], ['by default', 'by default']] : [['', ''], ['identity', features.identityName]],
            column.identity ? (features.identityModes ? column.identity.mode : 'identity') : '',
            (value) => {
              if (value === '') delete column.identity;
              else {
                column.identity = { mode: features.identityModes ? (value as 'always' | 'by default') : 'by default', start: column.identity?.start ?? '1', increment: column.identity?.increment ?? '1', ...(column.identity?.min ? { min: column.identity.min } : {}) };
                column.nullable = false;
                delete column.default;
              }
              this.edited(true);
            },
            generated || (!features.identityChangeable && exists),
            !features.identityChangeable && exists ? `${features.identityName} cannot be added to or removed from a column that exists` : generated ? 'A computed column cannot be an identity' : 'Fill the column from a sequence',
          ),
          true,
        ),
        this.cell(this.input(key('comment'), t('Comment of {0}', column.name), column.comment ?? '', (value) => {
          if (value === '') delete column.comment;
          else column.comment = value;
          this.edited();
        }, features.comments ? {} : { disabled: true, title: t('{0} keeps no comments', dialectInfo(this.dialect).label) })),
        this.cell(
          (() => {
            const actions = el('span');
            actions.append(
              this.button('arrow-up', '', 'Move up (only columns that are not in the table yet)', () => (moveColumn(this.model, column.name, -1), this.edited(true)), exists || i === 0),
              this.button('arrow-down', '', 'Move down (only columns that are not in the table yet)', () => (moveColumn(this.model, column.name, 1), this.edited(true)), exists || i === this.model.columns.length - 1),
              this.button('trash', '', `Drop ${column.name}`, () => (removeColumn(this.model, this.dialect, column.name), this.edited(true))),
            );
            return actions;
          })(),
          true,
        ),
      );
      return row;
    });
    section.append(this.grid(['Name', 'Type', 'Null', 'Key', 'Default', 'Identity', 'Comment', ''], rows, [2, 3, 5, 7], 'dd-columns', 'Columns'));
    return section;
  }

  // ---- keys and constraints ---------------------------------------------------------------------------------------------------------

  private constraintsSection(): HTMLElement {
    const section = this.section(t('Keys and constraints'));
    const model = this.model;
    const mssql = this.dialect === 'mssql';
    const columns = model.columns.map((c) => c.name);

    // primary key
    section.append(el('h3', 'dd-sub', t('Primary key')));
    if (model.primaryKey) {
      const key = model.primaryKey;
      const row = el('tr', key.origin === undefined ? 'dd-new' : '');
      row.append(
        this.cell(this.input('pk:name', 'Primary key name', key.name, (value) => ((key.name = value), this.edited()), this.features.namedKey ? {} : { disabled: true, title: 'A MySQL primary key is always called PRIMARY' })),
        this.cell(el('span', 'dd-readonly', key.columns.map((c) => c.name).join(', ')), false),
        ...(mssql ? [this.cell(this.checkbox('pk:clustered', 'Clustered primary key', Boolean(key.clustered), (checked) => ((key.clustered = checked || undefined), this.edited())), true)] : []),
        this.cell(this.button('trash', '', 'Drop the primary key', () => ((model.primaryKey = undefined), this.edited(true))), true),
      );
      section.append(this.grid(['Name', 'Columns (tick Key in the columns above)', ...(mssql ? ['Clustered'] : []), ''], [row], mssql ? [2, 3] : [2], '', 'Primary key'));
    } else section.append(el('div', 'dd-empty', t('There is none. Tick Key on the columns that should make it.')));

    // unique constraints
    const addUniqueButton = this.button('add', 'Add unique constraint', 'Add a unique constraint', () => (addUnique(model, this.dialect, columns.slice(0, 1)), this.edited(true)));
    section.append(el('h3', 'dd-sub', t('Unique constraints')), addUniqueButton);
    if (model.uniques.length > 0) {
      section.append(
        this.grid(
          ['Name', 'Columns', ''],
          model.uniques.map((key, i) => {
            const row = el('tr', key.origin === undefined ? 'dd-new' : '');
            row.append(
              this.cell(this.input(`unique:${i}:name`, 'Unique constraint name', key.name, (value) => ((key.name = value), this.edited()))),
              this.cell(this.input(`unique:${i}:columns`, t('Columns of {0}', key.name), formatKeyColumns(key.columns), (value) => ((key.columns = parseKeyColumns(value)), this.edited()), { list: 'dd-columns', code: true })),
              this.cell(this.button('trash', '', `Drop ${key.name}`, () => ((model.uniques = model.uniques.filter((k) => k !== key)), this.edited(true))), true),
            );
            return row;
          }),
          [2],
          '',
          'Unique constraints',
        ),
      );
    }

    // checks
    const addCheckButton = this.button('add', 'Add check', 'Add a check constraint', () => (addCheck(model, this.dialect), this.edited(true)));
    section.append(el('h3', 'dd-sub', t('Checks')), addCheckButton);
    if (model.checks.length > 0) {
      section.append(
        this.grid(
          ['Name', 'Condition', ''],
          model.checks.map((check, i) => {
            const row = el('tr', check.origin === undefined ? 'dd-new' : '');
            row.append(
              this.cell(this.input(`check:${i}:name`, 'Check name', check.name, (value) => ((check.name = value), this.edited()))),
              this.cell(this.input(`check:${i}:expr`, t('Condition of {0}', check.name), check.expr, (value) => ((check.expr = value), this.edited()), { code: true, placeholder: mssql ? '[price] > 0' : 'price > 0' })),
              this.cell(this.button('trash', '', `Drop ${check.name}`, () => ((model.checks = model.checks.filter((c) => c !== check)), this.edited(true))), true),
            );
            return row;
          }),
          [2],
          '',
          'Checks',
        ),
      );
    }

    // foreign keys
    const addForeignButton = this.button('add', 'Add foreign key', 'Add a foreign key', () => {
      const first = this.init?.tables.find((t) => t !== `${model.schema}.${model.name}`) ?? `${model.schema}.${model.name}`;
      const dot = first.indexOf('.');
      addForeignKey(model, this.dialect, columns.slice(0, 1), { schema: first.slice(0, dot), table: first.slice(dot + 1), columns: [] });
      this.edited(true);
      post({ type: 'columnsOf', table: first });
    });
    section.append(el('h3', 'dd-sub', t('Foreign keys')), addForeignButton);
    if (model.foreignKeys.length > 0) {
      section.append(
        this.grid(
          ['Name', 'Columns', 'References', 'Its columns', 'On delete', 'On update', ''],
          model.foreignKeys.map((key, i) => this.foreignKeyRow(key, i)),
          [6],
          '',
          'Foreign keys',
        ),
      );
    }

    // what this form cannot edit
    if (model.others.length > 0) {
      section.append(
        el('h3', 'dd-sub', t('Other constraints (as the server writes them)')),
        this.grid(
          ['Name', 'Definition', ''],
          model.others.map((other, i) => {
            const row = el('tr');
            row.append(
              this.cell(el('span', 'dd-readonly', other.name)),
              this.cell(el('span', 'dd-readonly', other.definition)),
              this.cell(this.button('trash', '', `Drop ${other.name}`, () => ((model.others = model.others.filter((o) => o !== other)), this.edited(true))), true),
            );
            void i;
            return row;
          }),
          [2],
          '',
          'Other constraints',
        ),
      );
    }
    return section;
  }

  private foreignKeyRow(key: ForeignKeyDef, i: number): HTMLElement {
    const model = this.model;
    const row = el('tr', key.origin === undefined ? 'dd-new' : '');
    const target = `${key.refSchema}.${key.refTable}`;
    const known = this.refColumns.get(target);
    const actions = ACTIONS[this.dialect];
    row.append(
      this.cell(this.input(`fk:${i}:name`, 'Foreign key name', key.name, (value) => ((key.name = value), this.edited()))),
      this.cell(this.input(`fk:${i}:columns`, t('Columns of {0}', key.name), key.columns.join(', '), (value) => ((key.columns = parseList(value)), this.edited()), { list: 'dd-columns', code: true })),
      this.cell(this.input(`fk:${i}:table`, t('Table {0} points to', key.name), target, (value) => {
        const dot = value.indexOf('.');
        key.refSchema = dot < 0 ? model.schema : value.slice(0, dot);
        key.refTable = dot < 0 ? value : value.slice(dot + 1);
        this.edited();
        post({ type: 'columnsOf', table: `${key.refSchema}.${key.refTable}` });
      }, { list: 'dd-tables', on: 'change', code: true })),
      this.cell(this.input(`fk:${i}:refcolumns`, t('Columns {0} points to', key.name), key.refColumns.join(', '), (value) => ((key.refColumns = parseList(value)), this.edited()), { list: known ? `dd-ref-${i}` : undefined, code: true })),
      this.cell(this.select(`fk:${i}:delete`, t('On delete of {0}', key.name), actions.delete.map((a) => [a, a] as const), key.onDelete, (value) => ((key.onDelete = value as RefAction), this.edited()))),
      this.cell(this.select(`fk:${i}:update`, t('On update of {0}', key.name), actions.update.map((a) => [a, a] as const), key.onUpdate, (value) => ((key.onUpdate = value as RefAction), this.edited()), actions.update.length === 1, actions.update.length === 1 ? t('{0} has no ON UPDATE for foreign keys', dialectInfo(this.dialect).label) : undefined)),
      this.cell(this.button('trash', '', `Drop ${key.name}`, () => ((model.foreignKeys = model.foreignKeys.filter((k) => k !== key)), this.edited(true))), true),
    );
    return row;
  }

  // ---- indexes -------------------------------------------------------------------------------------------------------------------------

  private indexesSection(): HTMLElement {
    const model = this.model;
    const features = this.features;
    const add = this.button('add', 'Add index', 'Add an index', () => (addIndex(model, this.dialect, model.columns.slice(0, 1).map((c) => c.name)), this.edited(true)));
    const section = this.section('Indexes', add);
    if (model.indexes.length === 0) {
      section.append(el('div', 'dd-empty', t('There are none.')));
      return section;
    }
    const rows = model.indexes.map((index: IndexDef, i) => {
      const row = el('tr', index.origin === undefined ? 'dd-new' : '');
      const opaque = index.raw !== undefined;
      row.append(
        this.cell(this.input(`index:${i}:name`, 'Index name', index.name, (value) => ((index.name = value), this.edited()))),
        this.cell(this.checkbox(`index:${i}:unique`, `${index.name} is unique`, index.unique, (checked) => ((index.unique = checked), this.edited()), opaque, opaque ? 'This index is kept as the server writes it' : 'Unique'), true),
        this.cell(opaque ? el('span', 'dd-readonly', index.raw ?? '') : this.input(`index:${i}:columns`, t('Columns of {0}', index.name), formatKeyColumns(index.columns), (value) => ((index.columns = parseKeyColumns(value)), this.edited()), { list: 'dd-columns', code: true, placeholder: 'name, price desc' })),
        this.cell(opaque ? '' : this.input(`index:${i}:include`, t('Included columns of {0}', index.name), index.include.join(', '), (value) => ((index.include = parseList(value)), this.edited()), { list: 'dd-columns', code: true, disabled: !features.includes, title: features.includes ? undefined : t('{0} has no included columns', dialectInfo(this.dialect).label) })),
        this.cell(opaque ? '' : this.input(`index:${i}:where`, t('Filter of {0}', index.name), index.where ?? '', (value) => ((index.where = value === '' ? undefined : value), this.edited()), { code: true, disabled: !features.filters, title: features.filters ? undefined : t('{0} has no filtered indexes', dialectInfo(this.dialect).label), placeholder: this.dialect === 'mssql' ? '[qty] > 0' : '(qty > 0)' })),
        this.cell(this.button('trash', '', `Drop ${index.name}`, () => ((model.indexes = model.indexes.filter((x) => x !== index)), this.edited(true))), true),
      );
      return row;
    });
    section.append(this.grid(['Name', 'Unique', 'Columns', 'Included', 'Filter', ''], rows, [1, 5], '', 'Indexes'));
    return section;
  }

  private notesSection(): HTMLElement {
    const section = el('section', 'dd-section');
    if (this.model.notes.length === 0) return section;
    const list = el('ul', 'dd-notes');
    for (const note of this.model.notes) list.append(el('li', '', note));
    section.append(el('h2', '', t('Left out')), list);
    return section;
  }

  // ---- the SQL --------------------------------------------------------------------------------------------------------------------------

  private previewSection(): HTMLElement {
    const section = this.section('SQL');
    section.append(el('div', 'dd-steps'));
    return section;
  }

  private drawSteps(into: HTMLElement): void {
    if (this.plan.steps.length === 0) {
      into.replaceChildren(el('div', 'dd-empty', this.plan.problems.length > 0 ? t('Nothing can be run until what is wrong is fixed.') : this.init?.original ? t('No changes yet: what you edit shows up here as SQL.') : t('Nothing to run yet.')));
      return;
    }
    into.replaceChildren(
      ...this.plan.steps.map((step, i) => {
        const block = el('div', `dd-step${step.risky ? ' dd-risky' : ''}${this.failure?.step === i ? ' dd-failed' : ''}`);
        const note = el('div', 'dd-note', step.note);
        if (step.risky) note.append(' ', el('span', 'dd-risk', `— ${step.risky}`));
        block.append(note, el('pre', '', step.sql));
        return block;
      }),
    );
  }

  /** What the type box and the column boxes suggest. */
  private datalists(): HTMLElement {
    const lists = el('div');
    lists.hidden = true;
    const make = (id: string, values: readonly string[]): void => {
      const list = el('datalist');
      list.id = id;
      for (const value of values) {
        const option = el('option');
        option.value = value;
        list.append(option);
      }
      lists.append(list);
    };
    make('dd-types', this.init?.types ?? []);
    make('dd-columns', this.model.columns.map((c) => c.name));
    make('dd-tables', this.init?.tables ?? []);
    this.model.foreignKeys.forEach((key, i) => {
      const known = this.refColumns.get(`${key.refSchema}.${key.refTable}`);
      if (known) make(`dd-ref-${i}`, known);
    });
    return lists;
  }
}

new Designer(document.getElementById('app') as HTMLElement);
