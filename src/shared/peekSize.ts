// How tall the value panel at the foot of a viewer is, and how dragging its top edge or pressing the arrow keys on it
// changes that. Pure: the pages, the host's remembered table state and the tests all use it.

/** The height the value panel opens at, unless it was raised or lowered before. */
export const PEEK_DEFAULT = 190;
/** The least it can be lowered to: its heading and a line or two of the value. */
export const PEEK_MIN = 64;
/** Room left above it for the table: its header and two rows, so the grid never disappears. */
export const PEEK_GRID_MIN = 70;
/** As tall as a saved height is believed to be (the page clamps it to the room there is). */
export const PEEK_MAX_SAVED = 4000;
/** How much one arrow key press moves the edge. */
export const PEEK_KEY_STEP = 24;
/** How much one Page Up or Page Down press moves it. */
export const PEEK_PAGE_STEP = 96;

/** The most the panel can be in a body this tall: the grid keeps PEEK_GRID_MIN. */
export const peekMax = (bodyHeight: number): number => Math.max(PEEK_MIN, bodyHeight - PEEK_GRID_MIN);

/** A height the panel can take in a body this tall. */
export const clampPeekHeight = (height: number, bodyHeight: number): number => {
  const wanted = Number.isFinite(height) ? Math.round(height) : PEEK_DEFAULT;
  return Math.min(peekMax(bodyHeight), Math.max(PEEK_MIN, wanted));
};

/** The height when the top edge is dragged from `startY` to `clientY`: up raises it (and with it the height). */
export const peekDragHeight = (startHeight: number, startY: number, clientY: number, bodyHeight: number): number =>
  clampPeekHeight(startHeight + startY - clientY, bodyHeight);

/** The height after a key on the edge; undefined for keys that do not resize (the page leaves them alone). */
export const peekKeyHeight = (height: number, key: string, bodyHeight: number): number | undefined => {
  switch (key) {
    case 'ArrowUp':
      return clampPeekHeight(height + PEEK_KEY_STEP, bodyHeight);
    case 'ArrowDown':
      return clampPeekHeight(height - PEEK_KEY_STEP, bodyHeight);
    case 'PageUp':
      return clampPeekHeight(height + PEEK_PAGE_STEP, bodyHeight);
    case 'PageDown':
      return clampPeekHeight(height - PEEK_PAGE_STEP, bodyHeight);
    case 'Home':
      return PEEK_MIN;
    case 'End':
      return peekMax(bodyHeight);
    default:
      return undefined;
  }
};
