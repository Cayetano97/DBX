// A table viewer is addressed by a URI the workbench can keep: it is how an open tab is restored after a reload.
export const TABLE_SCHEME = 'dbx-table';
export const VIEWER_TYPE = 'dbx.tableViewer';

export interface TableTarget {
  conn: string;
  schema: string;
  table: string;
}

// Names are arbitrary text, so the two characters that would break the path are escaped.
const escape = (s: string): string => s.replace(/[%/]/g, (c) => (c === '%' ? '%25' : '%2F'));
const unescape = (s: string): string => s.replace(/%(25|2F)/g, (_, code: string) => (code === '25' ? '%' : '/'));

/** The URI path: connection id, schema and table, so the tab is labelled with the table name. */
export function tablePath(target: TableTarget): string {
  return `/${escape(target.conn)}/${escape(target.schema)}/${escape(target.table)}`;
}

export function parseTablePath(path: string): TableTarget | undefined {
  const parts = path.split('/');
  if (parts.length !== 4 || parts[0] !== '' || parts.slice(1).some((part) => part === '')) return undefined;
  return { conn: unescape(parts[1]), schema: unescape(parts[2]), table: unescape(parts[3]) };
}
