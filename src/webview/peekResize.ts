// The value panel's top edge: drag it up or down to raise or lower the panel, double-click it to go back to the usual
// height, and with the keyboard focus on it the arrow keys do the same. The height chosen is kept by the page.
import { clampPeekHeight, PEEK_DEFAULT, PEEK_MIN, peekDragHeight, peekKeyHeight, peekMax } from '../shared/peekSize.ts';

export interface PeekSizeOwner {
  /** The height the person chose before, if any. */
  height(): number | undefined;
  /** Keeps the height the person just chose. */
  remember(height: number): void;
}

/** The value panel edge that can be dragged, with focus: arrow keys, Page Up/Down, Home and End also move it. */
export class PeekResizer {
  private readonly body: HTMLElement;
  private readonly handle: HTMLElement;
  private readonly owner: PeekSizeOwner;
  private current = PEEK_DEFAULT;
  private dragging: { startY: number; startHeight: number } | undefined;

  constructor(body: HTMLElement, handle: HTMLElement, owner: PeekSizeOwner) {
    this.body = body;
    this.handle = handle;
    this.owner = owner;
    handle.addEventListener('pointerdown', this.onDown);
    handle.addEventListener('dblclick', this.onDouble);
    handle.addEventListener('keydown', this.onKey);
  }

  /** The height the panel has now (or last had). */
  get height(): number {
    return this.current;
  }

  /** The panel was shown, or the window changed size: take the height remembered and keep the grid some room. */
  fit(): void {
    this.put(this.owner.height() ?? PEEK_DEFAULT);
  }

  show(): void {
    this.put(this.owner.height() ?? PEEK_DEFAULT);
    window.addEventListener('resize', this.onResize);
  }

  hide(): void {
    window.removeEventListener('resize', this.onResize);
    this.stopDrag();
    this.body.style.removeProperty('--dbx-peek');
  }

  private put(height: number): void {
    this.current = clampPeekHeight(height, this.body.clientHeight);
    this.body.style.setProperty('--dbx-peek', `${this.current}px`);
    this.handle.setAttribute('aria-valuemin', String(PEEK_MIN));
    this.handle.setAttribute('aria-valuemax', String(peekMax(this.body.clientHeight)));
    this.handle.setAttribute('aria-valuenow', String(this.current));
  }

  private onResize = (): void => this.fit();

  private onDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    this.dragging = { startY: e.clientY, startHeight: this.current };
    window.addEventListener('pointermove', this.onMove);
    window.addEventListener('pointerup', this.onUp);
    window.addEventListener('pointercancel', this.onUp);
    document.body.classList.add('dbx-peek-dragging');
    this.handle.classList.add('dbx-resizing');
    this.handle.focus({ preventScroll: true });
  };

  private onMove = (e: PointerEvent): void => {
    const drag = this.dragging;
    if (drag) this.put(peekDragHeight(drag.startHeight, drag.startY, e.clientY, this.body.clientHeight));
  };

  private onUp = (): void => {
    const drag = this.dragging;
    this.stopDrag();
    if (drag && this.current !== drag.startHeight) this.owner.remember(this.current);
  };

  private stopDrag(): void {
    if (!this.dragging) return;
    this.dragging = undefined;
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
    window.removeEventListener('pointercancel', this.onUp);
    document.body.classList.remove('dbx-peek-dragging');
    this.handle.classList.remove('dbx-resizing');
  }

  private onDouble = (e: MouseEvent): void => {
    e.preventDefault();
    this.put(PEEK_DEFAULT);
    this.owner.remember(this.current);
  };

  private onKey = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = peekKeyHeight(this.current, e.key, this.body.clientHeight);
    if (next === undefined) return;
    e.preventDefault();
    const previous = this.current;
    this.put(next);
    if (this.current !== previous) this.owner.remember(this.current);
  };
}
