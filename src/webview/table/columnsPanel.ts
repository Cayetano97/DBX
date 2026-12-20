// The list of columns: which are shown and in what order, for when a header is out of reach (too many columns, or no mouse). The
// headers can do the same with a menu and by dragging.
import { el, icon } from '../dom.ts';
import { hideColumn, isHidden, moveBy, shownNames, showAll, showColumn, type ColumnLayout } from './layout.ts';
import { t } from '../i18n.ts';

export interface ColumnsPanelHost {
  /** Every column, as the table has them. */
  columns(): { name: string; type: string; isKey: boolean }[];
  layout(): ColumnLayout;
  change(next: ColumnLayout): void;
  /** The panel went away; `refocus` is false when the person clicked somewhere else (the keyboard is going there). */
  closed(refocus: boolean): void;
}

type Control = 'check' | 'up' | 'down';

export class ColumnsPanel {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly all: HTMLButtonElement;
  private readonly host: ColumnsPanelHost;
  private readonly toggle: HTMLElement;

  /** `toggle` is the button that opens the panel: a click on it is not "outside". */
  constructor(host: ColumnsPanelHost, toggle: HTMLElement) {
    this.host = host;
    this.toggle = toggle;
    this.all = el('button', 'dbx-tool', t('Show all'));
    this.all.type = 'button';
    this.all.dataset.action = 'columns-all';
    this.all.title = t('Show every column');
    const close = el('button', 'dbx-tool');
    close.type = 'button';
    close.title = t('Close (Escape)');
    close.dataset.action = 'columns-close';
    close.setAttribute('aria-label', t('Close the columns panel'));
    close.append(icon('close'));
    const head = el('div', 'dbx-columns-head');
    const title = el('b', '', t('Columns'));
    title.id = 'dbx-columns-title';
    head.append(title, el('span', 'dbx-columns-note', t('The top one is the left-most')), this.all, close);
    this.list = el('ul', 'dbx-columns-list');
    this.list.setAttribute('aria-labelledby', 'dbx-columns-title');
    this.root = el('div', 'dbx-columns');
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-labelledby', 'dbx-columns-title');
    this.root.hidden = true;
    this.root.append(head, this.list);

    this.all.addEventListener('click', () => {
      this.host.change(showAll(this.host.layout()));
      this.refresh();
    });
    close.addEventListener('click', () => this.close(true));
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      }
    });
    document.addEventListener('pointerdown', (e) => this.isOpen && !this.root.contains(e.target as Node) && !this.toggle.contains(e.target as Node) && this.close(false), true);
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.root.hidden = false;
    this.render();
    this.list.querySelector<HTMLElement>('input')?.focus();
  }

  /** `refocus` is false when the person clicked somewhere else. */
  close(refocus: boolean): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.host.closed(refocus);
  }

  /** What the list shows (tests look at this): each column with whether it is checked. */
  rows(): { name: string; shown: boolean }[] {
    return [...this.list.querySelectorAll<HTMLElement>('[data-col]')].map((row) => ({ name: row.dataset.col ?? '', shown: row.querySelector<HTMLInputElement>('input')?.checked ?? false }));
  }

  /** The layout or the columns changed somewhere else: draw the list again, with the focus where it was. */
  refresh(): void {
    if (!this.isOpen) return;
    const active = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement : undefined;
    this.render(active ? { col: active.closest<HTMLElement>('[data-col]')?.dataset.col, control: active.dataset.control as Control | undefined } : undefined);
  }

  private render(focus?: { col?: string; control?: Control }): void {
    const layout = this.host.layout();
    const infos = new Map(this.host.columns().map((c) => [c.name, c]));
    const shown = shownNames(layout);
    this.list.textContent = '';
    for (const name of layout.order) {
      const info = infos.get(name);
      if (!info) continue;
      const hidden = isHidden(layout, name);
      const row = el('li', 'dbx-colrow');
      row.dataset.col = name;
      const check = el('input');
      check.type = 'checkbox';
      check.checked = !hidden;
      check.dataset.control = 'check';
      // the one column that is left cannot be hidden
      check.disabled = !hidden && shown.length <= 1;
      check.addEventListener('change', () => {
        this.host.change(check.checked ? showColumn(this.host.layout(), name) : hideColumn(this.host.layout(), name));
        this.refresh();
      });
      const label = el('label', 'dbx-colname');
      label.append(check, el('span', 'dbx-colname-text', name), el('span', 'dbx-coltype', info.type));
      const place = shown.indexOf(name);
      const up = this.mover(name, -1, hidden || place <= 0);
      const down = this.mover(name, 1, hidden || place < 0 || place >= shown.length - 1);
      row.append(label, up, down);
      this.list.append(row);
    }
    this.all.disabled = layout.hidden.length === 0;
    if (focus?.col !== undefined) {
      const row = [...this.list.querySelectorAll<HTMLElement>('[data-col]')].find((r) => r.dataset.col === focus.col);
      const wanted = row?.querySelector<HTMLElement>(`[data-control="${focus.control ?? 'check'}"]`);
      // a button that cannot go further is disabled: its row's checkbox takes the focus
      (wanted && !(wanted as HTMLButtonElement).disabled ? wanted : row?.querySelector<HTMLElement>('input'))?.focus();
    }
  }

  private mover(name: string, by: -1 | 1, disabled: boolean): HTMLButtonElement {
    const button = el('button', 'dbx-tool dbx-colmove');
    button.type = 'button';
    button.dataset.control = by < 0 ? 'up' : 'down';
    button.disabled = disabled;
    button.title = by < 0 ? t('Move up (towards the left)') : t('Move down (towards the right)');
    button.setAttribute('aria-label', by < 0 ? t('Move {0} up', name) : t('Move {0} down', name));
    button.append(icon(by < 0 ? 'arrow-up' : 'arrow-down'));
    button.addEventListener('click', () => {
      this.host.change(moveBy(this.host.layout(), name, by));
      this.refresh();
    });
    return button;
  }
}
