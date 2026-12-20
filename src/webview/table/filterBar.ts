// The filter box: one condition in SQL (what would follow WHERE), applied with Enter, with what the server says about it right beside it.
import { checkFilter } from '../../shared/view.ts';
import type { Dialect } from '../../sql/tokenize.ts';
import { el, icon } from '../dom.ts';
import { t } from '../i18n.ts';

export interface FilterBarEvents {
  /** The text was accepted by the checks that need no server: apply it. */
  apply(text: string): void;
  /** Take the filter off. */
  clear(): void;
  /** Escape: the keyboard goes back to the grid. */
  close(): void;
}

const MAX_LINES = 6;

export class FilterBar {
  readonly root: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly apply: HTMLButtonElement;
  private readonly clear: HTMLButtonElement;
  private readonly errorEl: HTMLElement;
  private readonly events: FilterBarEvents;
  private readonly dialect: () => Dialect;
  private applied = '';

  constructor(events: FilterBarEvents, dialect: () => Dialect) {
    this.events = events;
    this.dialect = dialect;
    this.input = el('textarea', 'dbx-input dbx-filter-input');
    this.input.rows = 1;
    this.input.spellcheck = false;
    this.input.autocomplete = 'off';
    this.input.placeholder = "Only rows where…  e.g. amount > 100 AND status = 'open'";
    this.input.setAttribute('aria-label', t('Filter: a condition in SQL, such as amount > 100 AND status = \'open\'. Enter applies it, Shift+Enter starts a new line.'));
    this.apply = el('button', 'dbx-tool dbx-filter-apply', t('Apply'));
    this.apply.type = 'button';
    this.apply.title = t('Show only the rows that meet the condition (Enter)');
    this.apply.dataset.action = 'filter-apply';
    this.clear = el('button', 'dbx-tool dbx-filter-clear', t('Clear'));
    this.clear.type = 'button';
    this.clear.title = t('Show every row again');
    this.clear.dataset.action = 'filter-clear';
    this.clear.disabled = true;
    this.errorEl = el('span', 'dbx-filter-error');
    this.errorEl.setAttribute('role', 'alert');
    this.root = el('div', 'dbx-filter');
    this.root.setAttribute('role', 'search');
    this.root.setAttribute('aria-label', t('Filter rows'));
    this.root.hidden = true;
    this.root.append(icon('filter'), this.input, this.apply, this.clear, this.errorEl);

    this.input.addEventListener('input', () => {
      this.setError(undefined);
      this.grow();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.events.close();
      }
    });
    this.apply.addEventListener('click', () => this.submit());
    this.clear.addEventListener('click', () => {
      this.input.value = '';
      this.grow();
      this.setError(undefined);
      this.events.clear();
      this.input.focus();
    });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  get text(): string {
    return this.input.value;
  }

  get hasFocus(): boolean {
    return this.root.contains(document.activeElement);
  }

  /** What is said beside the box about its text (empty when nothing is). */
  get errorText(): string {
    return this.errorEl.textContent ?? '';
  }

  /** Shows the box and puts the cursor in it. */
  open(): void {
    this.root.hidden = false;
    this.grow();
    this.input.focus();
    this.input.select();
  }

  /** Shows the box without taking the keyboard (a click elsewhere wrote a condition into it). */
  reveal(): void {
    this.root.hidden = false;
    this.grow();
  }

  hide(): void {
    this.root.hidden = true;
  }

  /** Puts a condition in the box, to be applied or edited. */
  setText(text: string): void {
    this.input.value = text;
    this.setError(undefined);
    this.grow();
  }

  /** The filter the table has now. The box shows it too, unless `show` is false (something else is being typed in it). */
  setApplied(text: string, show = true): void {
    this.applied = text.trim();
    this.clear.disabled = this.applied === '';
    if (!show) return;
    this.input.value = text;
    this.setError(undefined);
    this.grow();
  }

  setError(message: string | undefined): void {
    this.errorEl.textContent = message ?? '';
    this.errorEl.title = message ?? '';
    if (message) this.input.setAttribute('aria-invalid', 'true');
    else this.input.removeAttribute('aria-invalid');
  }

  /** Whatever the box holds is applied (or refused here, with the reason beside it). */
  submit(): void {
    const text = this.input.value.trim();
    const problem = checkFilter(text, this.dialect());
    if (problem) {
      this.setError(problem);
      return;
    }
    if (text === this.applied) {
      // nothing new to ask the server: just hand the keyboard back
      this.events.close();
      return;
    }
    this.events.apply(text);
  }

  private grow(): void {
    const lines = Math.min(MAX_LINES, Math.max(1, this.input.value.split('\n').length));
    this.input.rows = lines;
  }
}
