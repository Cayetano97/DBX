// "Import Data…": takes the rows of a CSV, TSV, JSON or JSON Lines file into a table (one that exists, or one made from the file), with settings you can
// change while the first rows show what they do, a choice of which column of the file goes where, and a progress bar that can be cancelled. The work is in
// run.ts; this is the part that asks.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import { createTableList } from '../ddl/script.ts';
import type { Node } from '../explorer/model.ts';
import type { SqlApi } from '../sql/index.ts';
import { confirmWrite, labelOf } from '../ui/confirmWrite.ts';
import { autoMap, guessConvertOptions, inferTable, makeConverter, type ConvertOptions, type InferredColumn, type TargetColumn } from './convert.ts';
import type { CsvRow } from './csvParse.ts';
import { factsFor, runImport, targetColumns, type ImportResult } from './run.ts';
import { formatOf, openRows, sniff, type Encoding, type ImportFormat, type SourceOptions } from './source.ts';

export interface ImportDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  sql: SqlApi;
  log: vscode.LogOutputChannel;
  schemaChanged(conn: string): void;
}

type Item<T> = vscode.QuickPickItem & { value: T };

const DELIMITERS: Item<string>[] = [
  { label: 'Comma ( , )', value: ',' },
  { label: 'Semicolon ( ; )', value: ';' },
  { label: 'Tab', value: '\t' },
  { label: 'Pipe ( | )', value: '|' },
];
const ENCODINGS: Item<Encoding>[] = [
  { label: 'UTF-8', value: 'utf-8' },
  { label: 'Windows-1252', description: 'What Excel writes in Western Europe and the Americas', value: 'windows-1252' },
  { label: 'UTF-16 (little endian)', value: 'utf-16le' },
  { label: 'UTF-16 (big endian)', value: 'utf-16be' },
];
const delimiterName = (d: string): string => DELIMITERS.find((x) => x.value === d)?.label ?? JSON.stringify(d);

const fmtRows = (n: number): string => n.toLocaleString('en');
const bytesText = (n: number): string => (n < 1_048_576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

function shown(value: string | null): string {
  return value === null ? 'NULL' : value.length > 30 ? `${value.slice(0, 27)}…` : value.replace(/\s+/g, ' ');
}

/** The first rows as a plain table, to look at. */
function previewText(columns: string[], rows: readonly CsvRow[]): string {
  const cells = [columns, ...rows.map((r) => columns.map((_, i) => shown(r[i] ?? null)))];
  const widths = columns.map((_, c) => Math.min(32, Math.max(...cells.map((r) => r[c]?.length ?? 0))));
  return cells.map((r) => r.map((v, c) => (v ?? '').padEnd(widths[c])).join(' | ').trimEnd()).join('\n');
}

export function registerImport(deps: ImportDeps): vscode.Disposable[] {
  const { manager, store } = deps;

  async function pickConnection(node?: Node): Promise<ConnectionProfile | undefined> {
    const id = node && 'conn' in node ? node.conn : undefined;
    const direct = id ? store.get(id) : undefined;
    if (direct) return direct;
    const profiles = store.list();
    if (profiles.length === 0) return void vscode.window.showInformationMessage('There are no connections yet.');
    const pick = await vscode.window.showQuickPick(profiles.map((p) => ({ label: p.name, description: p.engine, profile: p })), { placeHolder: 'Connection to import into' });
    return pick?.profile;
  }

  /** The table the rows go into: the one that was clicked, or chosen from the schema; or a name for a new one. */
  async function pickTarget(profile: ConnectionProfile, node?: Node): Promise<{ schema: string; table: string; isNew: boolean } | undefined> {
    if (node?.kind === 'object' && node.objectKind === 'table') return { schema: node.schema, table: node.name, isNew: false };
    let schema = node && 'schema' in node ? node.schema : undefined;
    if (!schema) {
      const schemas = await manager.schemas(profile.id);
      const pick = schemas.length === 1 ? { label: schemas[0].name } : await vscode.window.showQuickPick(schemas.map((s) => ({ label: s.name })), { placeHolder: 'Schema' });
      if (!pick) return undefined;
      schema = pick.label;
    }
    const tables = (await manager.objects(profile.id, schema)).filter((o) => o.kind === 'table');
    const NEW = '$(add) New table from the file…';
    const pick = await vscode.window.showQuickPick(
      [{ label: NEW, alwaysShow: true, description: 'It is made with the columns the values fit' }, ...tables.map((t) => ({ label: t.name, description: t.estimatedRows === null ? undefined : `~${fmtRows(t.estimatedRows)} rows` }))],
      { placeHolder: `Table in ${schema} to import into`, matchOnDescription: true },
    );
    if (!pick) return undefined;
    if (pick.label !== NEW) return { schema, table: pick.label, isNew: false };
    return { schema, table: '', isNew: true };
  }

  async function settingsMenu(file: string, start: SourceOptions, startRows: { columns: string[]; rows: CsvRow[] }): Promise<{ options: SourceOptions; convert: ConvertOptions; onProblem: 'stop' | 'skip'; columns: string[]; rows: CsvRow[] } | undefined> {
    let options = start;
    let { columns, rows } = startRows;
    let convert = guessConvertOptions(rows);
    let onProblem: 'stop' | 'skip' = 'stop';
    const reread = async (change: Partial<SourceOptions>): Promise<void> => {
      options = { ...options, ...change };
      const s = await sniff(file, 20, options);
      options = { ...s.options, ...change };
      columns = s.columns;
      rows = s.rows;
      convert = guessConvertOptions(rows);
    };
    for (;;) {
      const isCsv = options.format === 'csv';
      const items: Item<string>[] = [
        { label: '$(arrow-right) Next: choose the columns', description: `${columns.length} column${columns.length === 1 ? '' : 's'} in the file`, value: 'next' },
        { label: '$(eye) Preview the first rows', description: columns.slice(0, 5).join(', ') + (columns.length > 5 ? '…' : ''), value: 'preview' },
        ...(isCsv
          ? [
              { label: 'Delimiter', description: delimiterName(options.delimiter), value: 'delimiter' },
              { label: 'First row is the column names', description: options.header ? 'yes' : 'no', value: 'header' },
              { label: 'NULL is written as', description: options.nullText === '' ? 'nothing (an empty field is NULL, "" is empty text)' : JSON.stringify(options.nullText), value: 'null' },
            ]
          : []),
        { label: 'Encoding', description: ENCODINGS.find((e) => e.value === options.encoding)?.label, value: 'encoding' },
        { label: 'Dates are written', description: convert.dateOrder === 'iso' ? 'year-month-day only' : convert.dateOrder === 'dmy' ? 'day/month/year (and 2024-03-31)' : 'month/day/year (and 2024-03-31)', value: 'dates' },
        { label: 'Decimal mark', description: convert.decimalComma ? 'a comma (1.234,56)' : 'a point (1,234.56)', value: 'decimal' },
        { label: 'A row that does not fit', description: onProblem === 'stop' ? 'stop, and keep nothing' : 'leave that row out and go on', value: 'problem' },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: `Import ${path.basename(file)}`, placeHolder: 'Check how the file is read, then go on', ignoreFocusOut: true });
      if (!pick) return undefined;
      switch (pick.value) {
        case 'next':
          return { options, convert, onProblem, columns, rows };
        case 'preview': {
          const doc = await vscode.workspace.openTextDocument({ content: previewText(columns, rows), language: 'plaintext' });
          await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
          break;
        }
        case 'delimiter': {
          const d = await vscode.window.showQuickPick(DELIMITERS, { placeHolder: 'Delimiter' });
          if (d) await reread({ delimiter: d.value });
          break;
        }
        case 'header':
          await reread({ header: !options.header });
          break;
        case 'null': {
          const v = await vscode.window.showInputBox({ prompt: 'Text that means NULL (empty: an empty field is NULL)', value: options.nullText });
          if (v !== undefined) await reread({ nullText: v });
          break;
        }
        case 'encoding': {
          const e = await vscode.window.showQuickPick(ENCODINGS, { placeHolder: 'Encoding of the file' });
          if (e) await reread({ encoding: e.value });
          break;
        }
        case 'dates': {
          const d = await vscode.window.showQuickPick<Item<ConvertOptions['dateOrder']>>(
            [
              { label: 'Day first', description: '31/03/2024', value: 'dmy' },
              { label: 'Month first', description: '03/31/2024', value: 'mdy' },
              { label: 'Year first only', description: '2024-03-31', value: 'iso' },
            ],
            { placeHolder: 'How dates are written in the file' },
          );
          if (d) convert = { ...convert, dateOrder: d.value };
          break;
        }
        case 'decimal':
          convert = { ...convert, decimalComma: !convert.decimalComma };
          break;
        case 'problem':
          onProblem = onProblem === 'stop' ? 'skip' : 'stop';
          break;
      }
    }
  }

  /** Lets the person see, and change, which column of the file goes to which column of the table. */
  async function mappingMenu(file: string, columns: string[], rows: CsvRow[], target: readonly TargetColumn[], header: boolean): Promise<(string | null)[] | undefined> {
    const mapping = autoMap(columns, target, header);
    const targets = [...mapping.targets];
    const writable = target.filter((t) => !t.generated);
    for (;;) {
      const warnings = autoMap(columns, target, header).notes.length;
      void warnings;
      const taken = new Set(targets.filter((t): t is string => t !== null));
      const missing = writable.filter((t) => !taken.has(t.name) && !t.nullable && !t.hasDefault && !t.identity);
      const items: Item<number>[] = [
        { label: '$(check) Import', description: missing.length > 0 ? `$(warning) "${missing.map((m) => m.name).join('", "')}" cannot be NULL and gets nothing` : `${targets.filter(Boolean).length} of ${columns.length} columns`, value: -1 },
        ...columns.map((c, i) => ({ label: `${c}  →  ${targets[i] ?? '(not imported)'}`, description: `${rows[0]?.[i] === undefined ? '' : `e.g. ${shown(rows[0][i] ?? null)}`}${targets[i] ? `  ·  ${target.find((t) => t.name === targets[i])?.type ?? ''}` : ''}`, value: i })),
      ];
      const pick = await vscode.window.showQuickPick(items, { title: 'Which column goes where', placeHolder: 'Pick a column of the file to send it somewhere else, or Import', ignoreFocusOut: true });
      if (!pick) return undefined;
      if (pick.value === -1) {
        if (missing.length > 0) {
          const answer = await vscode.window.showWarningMessage(`${missing.map((m) => `"${m.name}"`).join(', ')} cannot be NULL and nothing in the file goes to it: the server will refuse the rows.`, { modal: true }, 'Import Anyway');
          if (answer !== 'Import Anyway') continue;
        }
        return targets;
      }
      const options = [{ label: '(not imported)', value: null as string | null }, ...writable.map((t) => ({ label: t.name, description: `${t.type}${t.nullable ? '' : ', not null'}`, value: t.name as string | null }))];
      const chosen = await vscode.window.showQuickPick(options, { placeHolder: `Column for "${columns[pick.value]}"` });
      if (!chosen) continue;
      // a column of the table takes one column of the file
      if (chosen.value !== null) for (let i = 0; i < targets.length; i++) if (targets[i] === chosen.value) targets[i] = null;
      targets[pick.value] = chosen.value;
    }
  }

  async function importData(node?: Node): Promise<void> {
    const profile = await pickConnection(node);
    if (!profile) return;
    if (profile.readOnly) return void vscode.window.showErrorMessage(`${profile.name} is read only: nothing can be imported into it.`);
    const files = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'File to import', filters: { 'Data files': ['csv', 'tsv', 'txt', 'tab', 'json', 'jsonl', 'ndjson', 'sql'], 'All files': ['*'] } });
    const file = files?.[0]?.fsPath;
    if (!file) return;
    if (formatOf(file) === 'sql') {
      // a script is run from an editor, where it can be read, changed and stopped
      const text = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString('utf8');
      await deps.sql.openQuery(profile.id, text);
      return void vscode.window.showInformationMessage('An SQL file is a script: it is open in an editor on this connection. Run all of it with Ctrl+Shift+Enter.');
    }
    try {
      const target = await pickTarget(profile, node);
      if (!target) return;
      let sniffed = await sniff(file);
      if (formatOf(file) === undefined) sniffed = await sniff(file, 20, { format: 'csv' });
      const settings = await settingsMenu(file, sniffed.options, { columns: sniffed.columns, rows: sniffed.rows });
      if (!settings) return;

      let tableName = target.table;
      let targetCols: TargetColumn[];
      let mapping: (string | null)[];
      let createSql: string[] = [];
      let inferred: InferredColumn[] | undefined;
      if (target.isNew) {
        const base = path.basename(file).replace(/\.[^.]*$/, '');
        const name = await vscode.window.showInputBox({ title: 'New table', prompt: `Name of the table to make in ${target.schema}`, value: base.replace(/[^A-Za-z0-9_]+/g, '_').toLowerCase(), validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_$# ]{0,127}$/.test(v.trim()) ? undefined : 'Use letters, digits and underscores, not starting with a digit') });
        if (name === undefined) return;
        tableName = name.trim();
        const opened = await openRows(file, settings.options);
        const sample: CsvRow[] = [];
        try {
          for await (const row of opened.rows) {
            sample.push(row);
            if (sample.length >= 10_000) break;
          }
        } finally {
          opened.close();
        }
        const made = inferTable(profile.engine, settings.columns, sample, settings.convert, target.schema, tableName);
        inferred = made.columns;
        createSql = createTableList(made.table, profile.engine);
        targetCols = made.columns.map((c) => ({ name: c.name, kind: c.kind, type: c.def.type, nullable: true }));
        mapping = made.columns.map((c) => c.name);
        const columnList = made.columns.map((c) => `${c.name} ${c.def.type}`).join('\n');
        const ok = await vscode.window.showInformationMessage(`Make the table ${target.schema}.${tableName} with these columns?`, { modal: true, detail: `${columnList}\n\nEvery column accepts NULL; there is no key. Change anything later with Design Table.` }, 'Make the Table');
        if (ok !== 'Make the Table') return;
      } else {
        const [def, infos] = await Promise.all([manager.tableDefinition(profile.id, target.schema, tableName), manager.columns(profile.id, target.schema, tableName)]);
        targetCols = targetColumns(def, infos);
        const chosen = await mappingMenu(file, settings.columns, settings.rows, targetCols, settings.options.header);
        if (!chosen) return;
        mapping = chosen;
      }
      if (mapping.every((m) => m === null)) return void vscode.window.showWarningMessage('No column of the file goes to a column of the table: there is nothing to import.');

      const sizeNote = bytesText((await sniff(file, 1, settings.options)).size);
      if (!(await confirmWrite(profile, `Import ${path.basename(file)} (${sizeNote}) into ${target.schema}.${tableName}`, createSql.length > 0 ? createSql.join('\n') : undefined))) return;

      if (createSql.length > 0) {
        const made = await manager.applyDdl(profile.id, createSql);
        if (!made.ok) return void vscode.window.showErrorMessage(`Could not make the table: ${made.message}`);
        deps.schemaChanged(profile.id);
      }
      const def = await manager.tableDefinition(profile.id, target.schema, tableName);
      // the kinds the file implied win over what the catalog says of a column made for it (Oracle's number(1) is a yes/no here)
      const cols = targetColumns(def, await manager.columns(profile.id, target.schema, tableName)).map((c) => ({ ...c, kind: inferred?.find((i) => i.name === c.name)?.kind ?? c.kind }));
      const converter = makeConverter(settings.columns, mapping, cols, settings.convert);
      const source = await openRows(file, settings.options);
      let cancelled = false;
      let result: ImportResult;
      try {
        result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Importing ${path.basename(file)} into ${tableName}`, cancellable: true }, async (progress, token) => {
          token.onCancellationRequested(() => (cancelled = true));
          let last = 0;
          return runImport(manager, {
            conn: profile.id,
            engine: profile.engine,
            schema: profile.engine === 'sqlite' ? '' : target.schema,
            table: tableName,
            rows: source.rows,
            converter,
            facts: factsFor(profile.engine, def, converter.columns.map((c) => c.name)),
            firstLine: settings.options.format === 'csv' && settings.options.header ? 2 : 1,
            onProblem: settings.onProblem,
            isCancelled: () => cancelled,
            progress: (p) => {
              const done = Math.min(100, (source.bytesRead() / Math.max(1, source.size)) * 100);
              progress.report({ increment: Math.max(0, done - last), message: `${fmtRows(p.inserted)} rows` });
              last = done;
            },
          });
        });
      } finally {
        source.close();
      }
      await report(profile, target.schema, tableName, result);
      if (result.status === 'done') deps.schemaChanged(profile.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.error(`Import failed: ${message}`);
      void vscode.window.showErrorMessage(`Could not import: ${message}`);
    }
  }

  async function report(profile: ConnectionProfile, schema: string, table: string, r: ImportResult): Promise<void> {
    const seconds = (r.ms / 1000).toFixed(r.ms < 10_000 ? 1 : 0);
    if (r.status === 'done') {
      const skipped = r.skipped > 0 ? ` ${fmtRows(r.skipped)} row${r.skipped === 1 ? '' : 's'} did not fit and ${r.skipped === 1 ? 'was' : 'were'} left out${r.problems.length > 0 ? ' (the first ones are in the DBX output)' : ''}.` : '';
      if (r.problems.length > 0) for (const p of r.problems) deps.log.warn(`Import into ${table}: line ${p.line} left out: ${p.messages.join('; ')}`);
      const answer = await vscode.window.showInformationMessage(`Imported ${fmtRows(r.inserted)} rows into ${table} in ${seconds} s.${skipped}`, 'Open Table');
      if (answer === 'Open Table') await vscode.commands.executeCommand('dbx.table.open', { kind: 'object', conn: profile.id, schema, name: table, objectKind: 'table', estimatedRows: null } satisfies Node);
    } else if (r.status === 'cancelled') {
      void vscode.window.showInformationMessage('Import cancelled: nothing was kept.');
    } else if (r.status === 'invalid') {
      const lines = r.problems.map((p) => `line ${p.line}: ${p.messages.join('; ')}`);
      const doc = await vscode.workspace.openTextDocument({ content: `Nothing was imported into ${labelOf(profile)} · ${schema}.${table}: ${fmtRows(r.skipped)} row${r.skipped === 1 ? '' : 's'} of ${fmtRows(r.read)} read did not fit${r.problems.length >= 50 ? ' (the first 50 are listed)' : ''}.\n\nFix the file, or choose "A row that does not fit: leave that row out" and import again.\n\n${lines.join('\n')}\n`, language: 'plaintext' });
      await vscode.window.showTextDocument(doc, { preview: true });
      void vscode.window.showErrorMessage(`Nothing was imported: ${fmtRows(r.skipped)} row${r.skipped === 1 ? '' : 's'} did not fit. The problems are listed in the editor that opened.`);
    } else {
      const where = r.failedLines ? ` (lines ${fmtRows(r.failedLines.from)} to ${fmtRows(r.failedLines.to)} of the file)` : '';
      void vscode.window.showErrorMessage(`The server refused the rows${where}: ${r.error ?? ''} Nothing was kept.`);
    }
  }

  return [vscode.commands.registerCommand('dbx.import.open', importData)];
}
