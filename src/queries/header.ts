import { tr } from '../shared/translate.ts';
// Saved queries are .sql files in a folder. The connection a query belongs to is the first line of the file, a comment, so the file stays plain
// SQL that any tool can open: `-- @dbx connection: Local PostgreSQL`. Pure.

const HEADER = /^--[ \t]*@dbx[ \t]+connection:[ \t]*([^\r\n]*?)[ \t]*(?:\r?\n|$)/;

/** The connection a saved query names, and the SQL without that line. */
export function readHeader(text: string): { connection?: string; body: string } {
  const m = HEADER.exec(text);
  if (!m) return { body: text };
  return { connection: m[1] || undefined, body: text.slice(m[0].length) };
}

/** The text with the connection as its first line (replacing one that was there); no connection, no line. */
export function withHeader(text: string, connection: string | undefined): string {
  const { body } = readHeader(text);
  return connection ? `-- @dbx connection: ${connection.replace(/[\r\n]+/g, ' ')}\n${body}` : body;
}

/** The text with the header naming `from` changed to `to`, or undefined when it names another connection (or none). */
export function renameConnection(text: string, from: string, to: string): string | undefined {
  const { connection, body } = readHeader(text);
  return connection === from ? withHeader(body, to) : undefined;
}

/** A file name for what the person typed: nothing a file system or a path would take for something else. */
export function fileNameFor(name: string): string {
  const base = name
    .replace(/\.sql$/i, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  return `${base.slice(0, 100).trim() || 'query'}.sql`;
}

/** Why this is not a name for a file or a folder, or undefined when it is. */
export function nameProblem(name: string): string | undefined {
  const text = name.trim();
  if (text === '') return tr('A name is required');
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001F]/.test(text)) return tr('A name cannot have any of \\ / : * ? " < > |');
  if (/^\.+$/.test(text)) return tr('That is not a name');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(text)) return tr('That name is reserved by Windows');
  return undefined;
}

/** A name for a new saved query: what its first statement says. */
export function titleOf(sql: string): string {
  const { body } = readHeader(sql);
  const line = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '' && !l.startsWith('--') && !l.startsWith('/*'));
  const words = (line ?? '').replace(/\s+/g, ' ').replace(/[;]+$/, '');
  return words.length > 60 ? `${words.slice(0, 57)}…` : words;
}

/** `name.sql`, then `name (2).sql`…: a name that is not taken. */
export function freeName(file: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((t) => t.toLowerCase()));
  if (!used.has(file.toLowerCase())) return file;
  const base = file.replace(/\.sql$/i, '');
  for (let i = 2; ; i++) if (!used.has(`${base} (${i}).sql`.toLowerCase())) return `${base} (${i}).sql`;
}
