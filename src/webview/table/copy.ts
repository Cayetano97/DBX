/** Most rows one copy may take, so a stray Shift+End does not try to pull ten million rows into the clipboard. */
export const MAX_COPY_ROWS = 100_000;

// Tab-separated like a spreadsheet would write it: a value that contains a tab, a line break or a quote is quoted.
function field(value: string | null): string {
  if (value === null) return '';
  return /[\t\r\n"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function toTsv(rows: readonly (readonly (string | null)[])[], header?: readonly string[]): string {
  const lines = rows.map((row) => row.map(field).join('\t'));
  return (header ? [header.map(field).join('\t'), ...lines] : lines).join('\n');
}

/**
 * Reads what the user typed into "go to row": plain digits, or digits grouped by thousands with any usual separator
 * (1,234 / 1.234 / 1_234 / 1 234), 1-based. A lone "1.5" is not a row. Returns the 0-based row clamped into the
 * table, or undefined when the text is not a row number.
 */
export function parseRowNumber(text: string, rowCount: number): number | undefined {
  const typed = text.trim();
  if (!/^\d+$/.test(typed) && !/^\d{1,3}(?:[,._' ]\d{3})+$/.test(typed)) return undefined;
  const row = Number(typed.replace(/[,._' ]/g, ''));
  if (!Number.isSafeInteger(row) || row < 1) return undefined;
  return Math.min(row, Math.max(1, rowCount)) - 1;
}
