// A context menu for the page: opened at a point (a right click) or where the keyboard is (the menu key), driven with the arrow keys,
// closed by Escape, a click elsewhere, or choosing an item.
import { el } from '../dom.ts';
import { t } from '../i18n.ts';

export interface MenuItem {
  label: string;
  /** What choosing the item does. */
  run?: () => void;
  /** Greyed out; `why` (the tooltip) says what is missing. */
  disabled?: boolean;
  why?: string;
  /** A line between groups of items (no label needed). */
  separator?: boolean;
  /** Shown to the right: the key that does the same. */
  hint?: string;
}

const EDGE = 6;

export class ContextMenu {
  private readonly root: HTMLElement;
  private onClose: (() => void) | undefined;

  constructor(host: HTMLElement) {
    this.root = el('div', 'dbx-menu');
    this.root.setAttribute('role', 'menu');
    this.root.hidden = true;
    this.root.addEventListener('keydown', (e) => this.onKey(e));
    host.append(this.root);
    // A click anywhere else closes it (the click itself is not swallowed: it may be the next right click).
    document.addEventListener('pointerdown', (e) => this.isOpen && !this.root.contains(e.target as Node) && this.close(false), true);
    window.addEventListener('blur', () => this.close(false));
    window.addEventListener('resize', () => this.close(false));
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** Opens the menu with its first item that can be chosen in focus. `onClose` runs when it goes away, whichever way. */
  open(items: readonly MenuItem[], at: { x: number; y: number }, label: string, onClose?: () => void): void {
    this.close(false);
    this.onClose = onClose;
    this.root.textContent = '';
    this.root.setAttribute('aria-label', t(label));
    for (const item of items) {
      if (item.separator) {
        const line = el('div', 'dbx-menusep');
        line.setAttribute('role', 'separator');
        this.root.append(line);
        continue;
      }
      const button = el('button', 'dbx-menuitem');
      button.type = 'button';
      button.tabIndex = -1;
      button.setAttribute('role', 'menuitem');
      button.append(el('span', 'dbx-menulabel', t(item.label)));
      if (item.hint) button.append(el('span', 'dbx-menuhint', item.hint));
      if (item.disabled) {
        button.setAttribute('aria-disabled', 'true');
        if (item.why) button.title = t(item.why);
      }
      button.addEventListener('click', () => {
        if (item.disabled) return;
        this.close(true);
        item.run?.();
      });
      this.root.append(button);
    }
    this.root.hidden = false;
    const { width, height } = this.root.getBoundingClientRect();
    this.root.style.left = `${Math.max(EDGE, Math.min(at.x, window.innerWidth - width - EDGE))}px`;
    this.root.style.top = `${Math.max(EDGE, Math.min(at.y, window.innerHeight - height - EDGE))}px`;
    this.enabled()[0]?.focus();
  }

  /** `refocus` is false when the person clicked somewhere else: the focus is going there. */
  close(refocus: boolean): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.root.textContent = '';
    const done = this.onClose;
    this.onClose = undefined;
    if (refocus) done?.();
  }

  /** What the open menu offers (tests look at this). */
  items(): { label: string; disabled: boolean }[] {
    return [...this.root.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => ({ label: item.querySelector('.dbx-menulabel')?.textContent ?? '', disabled: item.getAttribute('aria-disabled') === 'true' }));
  }

  /** Chooses an item by its label, the way a click would (tests). */
  choose(label: string): boolean {
    const item = [...this.root.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.querySelector('.dbx-menulabel')?.textContent === label);
    if (!item) return false;
    item.click();
    return true;
  }

  private enabled(): HTMLElement[] {
    return [...this.root.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')];
  }

  private onKey(e: KeyboardEvent): void {
    const items = this.enabled();
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    switch (e.key) {
      case 'ArrowDown':
        next = items[(at + 1) % items.length];
        break;
      case 'ArrowUp':
        next = items[(at - 1 + items.length) % items.length];
        break;
      case 'Home':
        next = items[0];
        break;
      case 'End':
        next = items[items.length - 1];
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
        return;
      case 'Tab':
        e.preventDefault();
        this.close(true);
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    next?.focus();
  }
}
