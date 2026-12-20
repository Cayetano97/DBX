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
import { showError, showWarning, showInfo, showPick, showInput } from '../ui/messages.ts';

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
    if (profiles.length === 0) return void showInfo('There are no connections yet.');
    const pick = await showPick(profiles.map((p) => ({ label: p.name, description: p.engine, profile: p })), { placeHolder: vscode.l10n.t('Connection to import into') });
    return pick?.profile;
  }

  /** The table the rows go into: the one that was clicked, or chosen from the schema; or a name for a new one. */
  async function pickTarget(profile: ConnectionProfile, node?: Node): Promise<{ schema: string; table: string; isNew: boolean } | undefined> {
    if (node?.kind === 'object' && node.objectKind === 'table') return { schema: node.schema, table: node.name, isNew: false };
    let schema = node && 'schema' in node ? node.schema : undefined;
    if (!schema) {
      const schemas = await manager.schemas(profile.id);
      const pick = schemas.length === 1 ? { label: schemas[0].name } : await showPick(schemas.map((s) => ({ label: s.name })), { placeHolder: vscode.l10n.t('Schema') });
      if (!pick) return undefined;
      schema = pick.label;
    }
    const tables = (await manager.objects(profile.id, schema)).filter((o) => o.kind === 'table');
    const NEW = vscode.l10n.t('$(add) New table from the file…');
    const pick = await showPick(
      [{ label: NEW, alwaysShow: true, description: 'It is made with the columns the values fit' }, ...tables.map((t) => ({ label: t.name, description: t.estimatedRows === null ? undefined : vscode.l10n.t('~{0} rows', fmtRows(t.estimatedRows)) }))],
      { placeHolder: vscode.l10n.t('Table in {0} to import into', schema), matchOnDescription: true },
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
        { label: '$(arrow-right) Next: choose the columns', description: vscode.l10n.t('{0} {1} in the file', columns.length, vscode.l10n.t(columns.length === 1 ? 'column' : 'columns')), value: 'next' },
        { label: '$(eye) Preview the first rows', description: columns.slice(0, 5).join(', ') + (columns.length > 5 ? '…' : ''), value: 'preview' },
        ...(isCsv
          ? [
              { label: 'Delimiter', description: delimiterName(options.delimiter), value: 'delimiter' },
              { label: 'First row is the column names', description: options.header ? vscode.l10n.t('yes') : vscode.l10n.t('no'), value: 'header' },
              { label: 'NULL is written as', description: options.nullText === '' ? vscode.l10n.t('nothing (an empty field is NULL, "" is empty text)') : JSON.stringify(options.nullText), value: 'null' },
            ]
          : []),
        { label: 'Encoding', description: ENCODINGS.find((e) => e.value === options.encoding)?.label, value: 'encoding' },
        { label: 'Dates are written', description: convert.dateOrder === 'iso' ? vscode.l10n.t('year-month-day only') : convert.dateOrder === 'dmy' ? vscode.l10n.t('day/month/year (and 2024-03-31)') : vscode.l10n.t('month/day/year (and 2024-03-31)'), value: 'dates' },
        { label: 'Decimal mark', description: convert.decimalComma ? vscode.l10n.t('a comma (1.234,56)') : vscode.l10n.t('a point (1,234.56)'), value: 'decimal' },
        { label: 'A row that does not fit', description: onProblem === 'stop' ? vscode.l10n.t('stop, and keep nothing') : vscode.l10n.t('leave that row out and go on'), value: 'problem' },
      ];
      const pick = await showPick(items, { title: vscode.l10n.t('Import {0}', path.basename(file)), placeHolder: vscode.l10n.t('Check how the file is read, then go on'), ignoreFocusOut: true });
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
          const d = await showPick(DELIMITERS, { placeHolder: vscode.l10n.t('Delimiter') });
          if (d) await reread({ delimiter: d.value });
          break;
        }
        case 'header':
          await reread({ header: !options.header });
          break;
        case 'null': {
          const v = await showInput({ prompt: vscode.l10n.t('Text that means NULL (empty: an empty field is NULL)'), value: options.nullText });
          if (v !== undefined) await reread({ nullText: v });
          break;
        }
        case 'encoding': {
          const e = await showPick(ENCODINGS, { placeHolder: vscode.l10n.t('Encoding of the file') });
          if (e) await reread({ encoding: e.value });
          break;
        }
        case 'dates': {
          const d = await showPick<Item<ConvertOptions['dateOrder']>>(
            [
              { label: 'Day first', description: '31/03/2024', value: 'dmy' },
              { label: 'Month first', description: '03/31/2024', value: 'mdy' },
              { label: 'Year first only', description: '2024-03-31', value: 'iso' },
            ],
            { placeHolder: vscode.l10n.t('How dates are written in the file') },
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
        { label: '$(check) Import', description: missing.length > 0 ? vscode.l10n.t('$(warning) "{0}" cannot be NULL and gets nothing', missing.map((m) => m.name).join('", "')) : vscode.l10n.t('{0} of {1} columns', targets.filter(Boolean).length, columns.length), value: -1 },
        ...columns.map((c, i) => ({ label: `${c}  →  ${targets[i] ?? vscode.l10n.t('(not imported)')}`, description: `${rows[0]?.[i] === undefined ? '' : vscode.l10n.t('e.g. {0}', shown(rows[0][i] ?? null))}${targets[i] ? `  ·  ${target.find((t) => t.name === targets[i])?.type ?? ''}` : ''}`, value: i })),
      ];
      const pick = await showPick(items, { title: vscode.l10n.t('Which column goes where'), placeHolder: vscode.l10n.t('Pick a column of the file to send it somewhere else, or Import'), ignoreFocusOut: true });
      if (!pick) return undefined;
      if (pick.value === -1) {
        if (missing.length > 0) {
          const answer = await showWarning(vscode.l10n.t('{0} cannot be NULL and nothing in the file goes to it: the server will refuse the rows.', missing.map((m) => `"${m.name}"`).join(', ')), { modal: true }, 'Import Anyway');
          if (answer !== 'Import Anyway') continue;
        }
        return targets;
      }
      const options = [{ label: '(not imported)', value: null as string | null }, ...writable.map((t) => ({ label: t.name, description: `${t.type}${t.nullable ? '' : vscode.l10n.t(', not null')}`, value: t.name as string | null }))];
      const chosen = await showPick(options, { placeHolder: vscode.l10n.t('Column for "{0}"', columns[pick.value]) });
      if (!chosen) continue;
      // a column of the table takes one column of the file
      if (chosen.value !== null) for (let i = 0; i < targets.length; i++) if (targets[i] === chosen.value) targets[i] = null;
      targets[pick.value] = chosen.value;
    }
  }

  async function importData(node?: Node): Promise<void> {
    const profile = await pickConnection(node);
    if (!profile) return;
    if (profile.readOnly) return void showError(vscode.l10n.t('{0} is read only: nothing can be imported into it.', profile.name));
    const files = await vscode.window.showOpenDialog({ canSelectMany: false, title: vscode.l10n.t('File to import'), filters: { [vscode.l10n.t('Data files')]: ['csv', 'tsv', 'txt', 'tab', 'json', 'jsonl', 'ndjson', 'sql'], [vscode.l10n.t('All files')]: ['*'] } });
    const file = files?.[0]?.fsPath;
    if (!file) return;
    if (formatOf(file) === 'sql') {
      // a script is run from an editor, where it can be read, changed and stopped
      const text = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString('utf8');
      await deps.sql.openQuery(profile.id, text);
      return void showInfo('An SQL file is a script: it is open in an editor on this connection. Run all of it with Ctrl+Shift+Enter.');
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
        const name = await showInput({ title: vscode.l10n.t('New table'), prompt: vscode.l10n.t('Name of the table to make in {0}', target.schema), value: base.replace(/[^A-Za-z0-9_]+/g, '_').toLowerCase(), validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_$# ]{0,127}$/.test(v.trim()) ? undefined : vscode.l10n.t('Use letters, digits and underscores, not starting with a digit')) });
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
        const ok = await showInfo(vscode.l10n.t('Make the table {0}.{1} with these columns?', target.schema, tableName), { modal: true, detail: vscode.l10n.t('{0}\n\nEvery column accepts NULL; there is no key. Change anything later with Design Table.', columnList) }, 'Make the Table');
        if (ok !== 'Make the Table') return;
      } else {
        const [def, infos] = await Promise.all([manager.tableDefinition(profile.id, target.schema, tableName), manager.columns(profile.id, target.schema, tableName)]);
        targetCols = targetColumns(def, infos);
        const chosen = await mappingMenu(file, settings.columns, settings.rows, targetCols, settings.options.header);
        if (!chosen) return;
        mapping = chosen;
      }
      if (mapping.every((m) => m === null)) return void showWarning('No column of the file goes to a column of the table: there is nothing to import.');

      const sizeNote = bytesText((await sniff(file, 1, settings.options)).size);
      if (!(await confirmWrite(profile, vscode.l10n.t('Import {0} ({1}) into {2}.{3}', path.basename(file), sizeNote, target.schema, tableName), createSql.length > 0 ? createSql.join('\n') : undefined))) return;

      if (createSql.length > 0) {
        const made = await manager.applyDdl(profile.id, createSql);
        if (!made.ok) return void showError(vscode.l10n.t('Could not make the table: {0}', made.message));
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
        result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Importing {0} into {1}', path.basename(file), tableName), cancellable: true }, async (progress, token) => {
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
              progress.report({ increment: Math.max(0, done - last), message: vscode.l10n.t('{0} rows', fmtRows(p.inserted)) });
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
      void showError(vscode.l10n.t('Could not import: {0}', message));
    }
  }

  async function report(profile: ConnectionProfile, schema: string, table: string, r: ImportResult): Promise<void> {
    const seconds = (r.ms / 1000).toFixed(r.ms < 10_000 ? 1 : 0);
    if (r.status === 'done') {
      const skipped = r.skipped > 0 ? ' ' + (r.skipped === 1 ? vscode.l10n.t('{0} row did not fit and was left out.', fmtRows(r.skipped)) : vscode.l10n.t('{0} rows did not fit and were left out.', fmtRows(r.skipped))) + (r.problems.length > 0 ? ' ' + vscode.l10n.t('(the first ones are in the DBX output)') : '') : '';
      if (r.problems.length > 0) for (const p of r.problems) deps.log.warn(`Import into ${table}: line ${p.line} left out: ${p.messages.join('; ')}`);
      const answer = await showInfo(vscode.l10n.t('Imported {0} rows into {1} in {2} s.{3}', fmtRows(r.inserted), table, seconds, skipped), 'Open Table');
      if (answer === 'Open Table') await vscode.commands.executeCommand('dbx.table.open', { kind: 'object', conn: profile.id, schema, name: table, objectKind: 'table', estimatedRows: null } satisfies Node);
    } else if (r.status === 'cancelled') {
      void showInfo('Import cancelled: nothing was kept.');
    } else if (r.status === 'invalid') {
      const lines = r.problems.map((p) => vscode.l10n.t('line {0}: {1}', p.line, p.messages.join('; ')));
      const tail = r.problems.length >= 50 ? ' ' + vscode.l10n.t('(the first 50 are listed)') : '';
      const content = r.skipped === 1
        ? vscode.l10n.t('Nothing was imported into {0} · {1}.{2}: 1 row of {3} read did not fit{4}.\n\nFix the file, or choose "A row that does not fit: leave that row out" and import again.\n\n{5}', labelOf(profile), schema, table, fmtRows(r.read), tail, lines.join('\n'))
        : vscode.l10n.t('Nothing was imported into {0} · {1}.{2}: {3} rows of {4} read did not fit{5}.\n\nFix the file, or choose "A row that does not fit: leave that row out" and import again.\n\n{6}', labelOf(profile), schema, table, fmtRows(r.skipped), fmtRows(r.read), tail, lines.join('\n'));
      const doc = await vscode.workspace.openTextDocument({ content, language: 'plaintext' });
      await vscode.window.showTextDocument(doc, { preview: true });
      void showError(vscode.l10n.t(r.skipped === 1 ? 'Nothing was imported: 1 row did not fit. The problems are listed in the editor that opened.' : 'Nothing was imported: {0} rows did not fit. The problems are listed in the editor that opened.', fmtRows(r.skipped)));
    } else {
      const where = r.failedLines ? vscode.l10n.t(' (lines {0} to {1} of the file)', fmtRows(r.failedLines.from), fmtRows(r.failedLines.to)) : '';
      void showError(vscode.l10n.t('The server refused the rows{0}: {1} Nothing was kept.', where, r.error ?? ''));
    }
  }

  return [vscode.commands.registerCommand('dbx.import.open', importData)];
}
