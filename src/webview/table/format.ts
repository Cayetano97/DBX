import { tr } from '../../shared/translate.ts';
import type { ColumnInfo, TypeKind } from '../../worker/protocol.ts';
import { decodeBinary } from '../binary.ts';

export type Align = 'left' | 'right';

export interface ColumnView {
  name: string;
  type: string;
  kind: TypeKind;
  nullable: boolean;
  isKey: boolean;
  align: Align;
  width: number;
  /** Display text for a raw value from the server. Replaced when `setBinaryMode` changes the column, so keep calling `view.format`. */
  format: (raw: string) => string;
  /** How a binary column reads (undefined for any other). */
  binaryMode: BinaryMode | undefined;
  setBinaryMode: (mode: BinaryMode) => void;
  /** A value as the person copies it: what the grid shows for text read from binary, the raw value otherwise. */
  plain: (raw: string) => string;
  /** Tooltip for the header. */
  title: string;
}

export const MIN_WIDTH = 56;
export const MAX_WIDTH = 460;

/** A value longer than the cap was read one character past it, which is how we know it was cut. */
export const isTruncated = (raw: string, cap: number): boolean => raw.length > cap;

const CONTROL = /[\r\n\t]/;

/** How a binary column reads: its text when it holds text (the encoding is guessed), or always as hexadecimal. */
export type BinaryMode = 'text' | 'hex';

/** Newlines and tabs become visible glyphs. */
const oneLine = (text: string): string => (CONTROL.test(text) ? text.replace(/\r\n|\r|\n/g, '↵').replace(/\t/g, '⇥') : text);

/** Makes one value fit on one line: newlines and tabs become visible glyphs, cut values end in an ellipsis. */
export function makeFormatter(kind: TypeKind, cap: number, binary: BinaryMode = 'hex'): (raw: string) => string {
  const clean = (raw: string): string => oneLine(raw.length > cap ? `${raw.slice(0, cap)}…` : raw);
  if (kind === 'boolean') return (raw) => (raw === 't' ? 'true' : raw === 'f' ? 'false' : raw);
  if (kind === 'binary' && binary === 'text') {
    return (raw) => {
      const decoded = decodeBinary(raw);
      if (!decoded) return clean(raw);
      const text = decoded.text.length > cap ? decoded.text.slice(0, cap) : decoded.text;
      return oneLine(raw.length > cap || decoded.text.length > cap ? `${text}…` : text);
    };
  }
  return clean;
}

export function columnView(info: ColumnInfo, cap: number): ColumnView {
  const facts = [info.type, info.nullable ? undefined : tr('not null'), info.isKey ? tr('key') : undefined].filter(Boolean).join(' · ');
  const binary = info.kind === 'binary';
  const view: ColumnView = {
    name: info.name,
    type: info.type,
    kind: info.kind,
    nullable: info.nullable,
    isKey: info.isKey,
    align: info.kind === 'number' ? 'right' : 'left',
    width: 120,
    binaryMode: binary ? 'text' : undefined,
    format: makeFormatter(info.kind, cap, binary ? 'text' : 'hex'),
    setBinaryMode: (mode) => {
      if (!binary) return;
      view.binaryMode = mode;
      view.format = makeFormatter(info.kind, cap, mode);
    },
    plain: (raw) => (view.binaryMode === 'text' ? (decodeBinary(raw)?.text ?? raw) : raw),
    title: `${info.name} · ${facts}`,
  };
  return view;
}

/**
 * Whether a cell is shown as the text a binary value holds, which is not what inline editing would be given (its
 * hexadecimal): activating it opens the value panel below instead of turning the cell into hex.
 */
export const shownAsText = (view: ColumnView, raw: string | null | undefined): boolean =>
  view.binaryMode === 'text' && typeof raw === 'string' && decodeBinary(raw) !== undefined;

/**
 * Column widths that fit the header and the rows already loaded. `measure` gives the pixel width of a string in the
 * grid's font (a canvas in the browser, a stub in tests); the key icon and padding are accounted for here. `hint` may
 * name a text the column must also be able to show: the first rows of a table say little about its last ones (an id
 * column starting at 1 has to fit the 8 digits it reaches).
 */
export function autosizeWidths(
  columns: readonly ColumnView[],
  sample: (row: number, col: number) => string | null | undefined,
  rows: number,
  measure: (text: string, bold: boolean) => number,
  hint?: (col: number) => string | undefined,
): number[] {
  const PADDING = 20;
  /** The arrow of a sorted column is drawn after its name: the name keeps its room when the column is sorted. */
  const SORT_MARK = 16;
  return columns.map((column, c) => {
    let width = measure(column.name, true) + PADDING + SORT_MARK + (column.isKey ? 18 : 0);
    for (let r = 0; r < rows; r++) {
      const value = sample(r, c);
      if (value === undefined) continue;
      width = Math.max(width, measure(value === null ? 'NULL' : column.format(value), false) + PADDING);
    }
    const wanted = hint?.(c);
    if (wanted) width = Math.max(width, measure(wanted, false) + PADDING);
    return Math.round(Math.min(MAX_WIDTH, Math.max(column.kind === 'number' ? 64 : MIN_WIDTH, width)));
  });
}
