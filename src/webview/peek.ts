// What the value panel shows for a cell: the text, and a note about it.
import { byteCount, decodeBinary } from './binary.ts';
import { fmt, prettyText, prettyValue } from './dom.ts';
import type { ColumnView } from './table/format.ts';

export interface PeekContent {
  text: string;
  note: string;
}

/** Binary values show the text they hold (XML and JSON indented) unless the column is set to hexadecimal; the note says how many bytes. */
export function peekContent(value: string, view: ColumnView): PeekContent {
  if (view.kind !== 'binary') return { text: prettyValue(value, view.kind, view.type), note: `${fmt(value.length)} characters` };
  const bytes = `${fmt(byteCount(value))} bytes`;
  if (view.binaryMode !== 'text') return { text: value, note: bytes };
  const decoded = decodeBinary(value);
  if (!decoded) return { text: value, note: `${bytes} · not text, shown as hexadecimal` };
  return { text: prettyText(decoded.text), note: `${bytes} · ${decoded.encoding}` };
}
