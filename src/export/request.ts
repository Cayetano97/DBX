import { tr } from '../shared/translate.ts';
// What the export page asks for, turned into what the worker is given. Pure: no VS Code, so that it is tested without it.
import type { Node } from '../explorer/model.ts';
import { DEFAULT_CSV } from '../worker/csv.ts';
import type { CsvOptions, ExportFormat, ExportJobSpec } from '../worker/protocol.ts';
import type { ExportTarget, PageFormat, PageRequest } from './protocol.ts';

export const FORMAT_EXTENSION: Record<PageFormat, string> = { csv: 'csv', 'csv-excel': 'csv', tsv: 'tsv', json: 'json', ndjson: 'ndjson', sql: 'sql' };

const WORKER_FORMAT: Record<PageFormat, ExportFormat> = { csv: 'csv', 'csv-excel': 'csv', tsv: 'tsv', json: 'json', ndjson: 'ndjson', sql: 'sql' };

/** How a CSV file is written for each of the three ways the page offers (the settings say the rest). */
export function csvOptionsFor(format: PageFormat, request: Pick<PageRequest, 'header' | 'nullText'>, newline: CsvOptions['newline']): CsvOptions {
  const base: CsvOptions = { ...DEFAULT_CSV, header: request.header, nullText: request.nullText, newline };
  if (format === 'csv-excel') return { ...base, delimiter: ';', bom: true };
  if (format === 'tsv') return { ...base, delimiter: '\t' };
  return base;
}

/** What a node of the tree stands for, as what an export starts with chosen: a connection is its whole database, a table is that table. Nothing for a node that holds no rows (a routine, a trigger). */
export function targetOf(node: Node): { conn: string; target: ExportTarget } | undefined {
  switch (node.kind) {
    case 'connection':
    case 'pinned':
      return { conn: node.conn, target: { scope: 'database' } };
    case 'schema':
      return { conn: node.conn, target: { scope: 'schema', schema: node.schema } };
    case 'folder':
      return { conn: node.conn, target: { scope: 'schema', schema: node.schema, ...(node.folder === 'tables' || node.folder === 'views' ? { only: node.folder } : {}) } };
    case 'object':
      return { conn: node.conn, target: { scope: 'object', schema: node.schema, object: node.name } };
    case 'column':
      return { conn: node.conn, target: { scope: 'column', schema: node.schema, object: node.object, column: node.column.name } };
    default:
      return undefined;
  }
}

/** Why a request cannot be run, or undefined when it can. */
export function checkRequest(request: PageRequest): string | undefined {
  if (request.items.length === 0) return tr('Choose at least one table or view.');
  if (!request.data && !request.structure) return tr('Choose the data, the structure or both.');
  if (request.path.trim() === '') return request.layout === 'folder' ? tr('Choose the folder to write the files in.') : tr('Choose the file to write.');
  if (request.layout === 'file' && request.format !== 'sql' && request.data && request.items.length > 1) return tr('One file holds one table in this format: choose a folder, or SQL.');
  if (request.layout === 'file' && request.format !== 'sql' && request.data && request.structure) return tr('The structure is SQL: write it with SQL, or in a folder.');
  if (request.nullText !== '' && (/["\r\n]/.test(request.nullText) || request.nullText.includes(request.format === 'csv-excel' ? ';' : request.format === 'tsv' ? '\t' : ','))) return tr('What NULL is written as cannot have the delimiter, quotes or line breaks in it.');
  return undefined;
}

export function toSpec(request: PageRequest, newline: CsvOptions['newline']): ExportJobSpec {
  const limit = request.rowLimit !== undefined && Number.isFinite(request.rowLimit) && request.rowLimit >= 1 ? Math.floor(request.rowLimit) : undefined;
  const parallel = request.parallel !== undefined && Number.isFinite(request.parallel) ? Math.max(1, Math.min(8, Math.floor(request.parallel))) : undefined;
  return {
    format: WORKER_FORMAT[request.format],
    csv: csvOptionsFor(request.format, request, newline),
    items: request.items.map((i) => ({ schema: i.schema, name: i.name, kind: i.kind, ...(i.columns && i.columns.length > 0 ? { columns: i.columns } : {}) })),
    data: request.data,
    structure: request.structure,
    layout: request.layout,
    path: request.path.trim(),
    ...(limit !== undefined ? { rowLimit: limit } : {}),
    ...(parallel !== undefined ? { parallel } : {}),
  };
}
