// Exporting the rows of a table viewer to a CSV file: what the person is asked (the format, then the file), how far it has got
// and how it ended, as VS Code shows them. The writing itself is the worker's.
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import { csvSettings } from '../core/settings.ts';
import { plain } from '../ui/plain.ts';
import { DEFAULT_CSV } from '../worker/csv.ts';
import type { CsvOptions, CsvResult } from '../worker/protocol.ts';
import { showError, showInfo, showPick } from '../ui/messages.ts';

interface Format {
  label: string;
  description: string;
  extension: string;
  /** What this format changes of the options. */
  options: Partial<CsvOptions>;
}

export const FORMATS: readonly Format[] = [
  { label: 'Comma-separated', description: '.csv · UTF-8, what most tools expect', extension: 'csv', options: {} },
  { label: vscode.l10n.t('Semicolon-separated, for Excel'), description: vscode.l10n.t('.csv · UTF-8 with a byte order mark: Excel in Spanish and other languages that write 1,5 opens it in columns'), extension: 'csv', options: { delimiter: ';', bom: true } },
  { label: 'Tab-separated', description: '.tsv · UTF-8, pastes into a spreadsheet', extension: 'tsv', options: { delimiter: '\t' } },
];

export interface ExportRequest {
  manager: ConnectionManager;
  session: number;
  /** `schema.table`: the title, and what the file is called unless the person says otherwise. */
  name: string;
  /** The columns to write, in the order they are shown. */
  columns: string[];
  /** Changes not saved yet: the file has what is in the database. */
  pending: number;
}

export interface ExportOutcome {
  path: string;
  result: CsvResult;
}

let nextExport = 1;
let lastFolder: string | undefined;
let lastFormat = 0;

const count = (n: number): string => n.toLocaleString('en');

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** A file name made of what the table is called: no character a file system objects to. */
export const fileNameFor = (name: string, extension: string): string => `${name.replace(/[\\/:*?"<>|\0-\x1f]+/g, '_')}.${extension}`;

/** Past this the editor would not show the file anyway. */
const OPEN_LIMIT_BYTES = 50 * 1024 * 1024;

/** Asks how and where, then writes the file while a notification shows the progress and offers Cancel. Resolves with nothing when the person gave up. */
export async function runExport(request: ExportRequest): Promise<ExportOutcome | undefined> {
  const { manager, session, name, columns } = request;
  const order = [lastFormat, ...FORMATS.keys()].filter((v, i, all) => all.indexOf(v) === i);
  const picked = await showPick(
    order.map((i) => ({ label: FORMATS[i].label, description: FORMATS[i].description, index: i })),
    { title: vscode.l10n.t('Export {0}', name), placeHolder: columns.length === 1 ? vscode.l10n.t('How should the column be written?') : vscode.l10n.t('How should the {0} columns be written?', columns.length) },
  );
  if (!picked) return undefined;
  lastFormat = picked.index;
  const format = FORMATS[picked.index];
  const folder = lastFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  const target = await vscode.window.showSaveDialog({
    title: vscode.l10n.t('Export {0}', name),
    saveLabel: vscode.l10n.t('Export'),
    defaultUri: vscode.Uri.file(path.join(folder, fileNameFor(name, format.extension))),
    filters: format.extension === 'csv' ? { [vscode.l10n.t('CSV files')]: ['csv'], [vscode.l10n.t('All files')]: ['*'] } : { [vscode.l10n.t('Tab-separated files')]: ['tsv', 'tab'], [vscode.l10n.t('All files')]: ['*'] },
  });
  if (!target) return undefined;
  const file = target.fsPath;
  lastFolder = path.dirname(file);
  const options: CsvOptions = { ...DEFAULT_CSV, ...csvSettings(), ...format.options };
  const exportId = nextExport++;
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Exporting {0} to {1}', name, path.basename(file)), cancellable: true },
      async (progress, token) => {
        const listener = manager.onExportEvent((e) => {
          if (e.session === session && e.export === exportId) progress.report({ message: vscode.l10n.t('{0} rows · {1}', count(e.rows), formatBytes(e.bytes)) });
        });
        token.onCancellationRequested(() => void manager.cancelExport(session, exportId));
        try {
          return await manager.exportCsv(session, exportId, { path: file, columns, options });
        } finally {
          listener.dispose();
        }
      },
    );
    if (result.cancelled) {
      void showInfo('Export cancelled. No file was written.');
      return { path: file, result };
    }
    const seconds = result.ms < 1000 ? `${Math.round(result.ms)} ms` : `${(result.ms / 1000).toFixed(1)} s`;
    const note = request.pending > 0 ? ' ' + vscode.l10n.t('The {0} pending {1} not in it: it has what is in the database.', count(request.pending), vscode.l10n.t(request.pending === 1 ? 'change is' : 'changes are')) : '';
    const actions = result.bytes <= OPEN_LIMIT_BYTES ? ['Open', 'Show in Folder'] : ['Show in Folder'];
    void showInfo(vscode.l10n.t('Exported {0} {1} ({2}) to {3} in {4}.{5}', count(result.rows), vscode.l10n.t(result.rows === 1 ? 'row' : 'rows'), formatBytes(result.bytes), file, seconds, note), ...actions).then((choice) => {
      if (choice === 'Open') void vscode.commands.executeCommand('vscode.open', target);
      else if (choice === 'Show in Folder') void vscode.commands.executeCommand('revealFileInOS', target);
    });
    return { path: file, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    void showError(plain(vscode.l10n.t('Could not export {0}: {1}', name, message)));
    throw err;
  }
}
