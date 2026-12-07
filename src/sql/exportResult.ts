// "Export results": takes a result set of the last run of an SQL editor to a file. The format is asked for, then the file; the rows
// are read from the worker's spool in turns, with progress and Cancel.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { csvSettings } from '../core/settings.ts';
import type { DocSession } from './service.ts';
import { RESULT_FORMATS, writeResult, type ResultFormat } from './resultFile.ts';

export interface ExportResultDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
}

const sizeText = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

/** Asks what to write and where, and writes result set `setId` of the editor's last run. */
export async function exportResultSet(deps: ExportResultDeps, session: DocSession | undefined, setId: number | undefined): Promise<void> {
  const run = session?.run;
  if (!session || !run || session.queryId === undefined) return void vscode.window.showInformationMessage('Run a query first: there are no results to export.');
  const sets = run.sets.filter((s) => s !== undefined);
  if (sets.length === 0) return void vscode.window.showInformationMessage('This run has no result set to export.');
  if (run.status === 'running') return void vscode.window.showInformationMessage('Wait for the query to finish, or cancel it, before exporting.');

  let set = sets.find((s) => s.id === setId);
  if (!set) {
    if (sets.length === 1) set = sets[0];
    else {
      const pick = await vscode.window.showQuickPick(
        sets.map((s) => ({ label: `Result ${s.id + 1}`, description: `${s.rows.toLocaleString('en')} rows · ${s.columns.length} columns`, set: s })),
        { placeHolder: 'Result set to export' },
      );
      if (!pick) return;
      set = pick.set;
    }
  }
  const chosen = set;
  const profile = deps.store.get(session.conn);

  const format = await vscode.window.showQuickPick(
    RESULT_FORMATS.map((f) => ({ label: f.label, description: f.description, format: f.value, extension: f.extension })),
    { placeHolder: `Export ${chosen.rows.toLocaleString('en')} rows as…`, matchOnDescription: true },
  );
  if (!format) return;

  let table = 'result';
  if (format.format === 'sql') {
    const name = await vscode.window.showInputBox({ title: 'Export as INSERT statements', prompt: 'Name of the table the rows go into', value: table, validateInput: (v) => (v.trim() === '' ? 'A name is required' : undefined) });
    if (name === undefined) return;
    table = name.trim();
  }

  const base = path.basename(session.uri.path).replace(/\.[^.]*$/, '') || 'results';
  const folder = vscode.workspace.getWorkspaceFolder(session.uri)?.uri ?? vscode.Uri.file(path.dirname(session.uri.fsPath));
  const target = await vscode.window.showSaveDialog({
    title: 'Export results',
    defaultUri: vscode.Uri.joinPath(folder, `${base}${sets.length > 1 ? `-${chosen.id + 1}` : ''}.${format.extension}`),
    filters: { [format.label]: [format.extension] },
  });
  if (!target) return;
  if (target.scheme !== 'file') return void vscode.window.showErrorMessage('Results can only be exported to a file on this machine.');

  const queryId = session.queryId;
  const csv = csvSettings();
  let cancelled = false;
  try {
    const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Exporting ${chosen.rows.toLocaleString('en')} rows to ${path.basename(target.fsPath)}`, cancellable: true }, async (progress, token) => {
      token.onCancellationRequested(() => (cancelled = true));
      let last = 0;
      return writeResult({
        path: target.fsPath,
        format: format.format as ResultFormat,
        columns: chosen.columns,
        total: chosen.rows,
        read: (start, count) => deps.manager.queryRows(queryId, chosen.id, start, count),
        csv: { delimiter: ',', header: csv.header, nullText: csv.nullText, bom: false, newline: csv.newline },
        dialect: profile?.engine ?? 'pg',
        table,
        isCancelled: () => cancelled,
        progress: (rows) => {
          progress.report({ increment: chosen.rows === 0 ? 0 : ((rows - last) / chosen.rows) * 100 });
          last = rows;
        },
      });
    });
    if (outcome.cancelled) return void vscode.window.setStatusBarMessage('Export cancelled', 3000);
    const notes = [chosen.truncated ? `The result itself was cut at ${chosen.rows.toLocaleString('en')} rows (a limit of the query).` : undefined, outcome.clipped ? 'Excel holds 1,048,576 rows per sheet: the rest was left out.' : undefined].filter(Boolean).join(' ');
    const open = await vscode.window.showInformationMessage(`Exported ${outcome.rows.toLocaleString('en')} rows (${sizeText(outcome.bytes)}) to ${path.basename(target.fsPath)}.${notes ? ` ${notes}` : ''}`, 'Open', 'Reveal');
    if (open === 'Open') await vscode.commands.executeCommand('vscode.open', target);
    else if (open === 'Reveal') await vscode.commands.executeCommand('revealFileInOS', target);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error(`Export of results failed: ${message}`);
    void vscode.window.showErrorMessage(`Could not export the results: ${message}`);
  }
}
