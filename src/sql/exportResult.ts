// "Export results": takes a result set of the last run of an SQL editor to a file. The format is asked for, then the file; the rows
// are read from the worker's spool in turns, with progress and Cancel.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { csvSettings } from '../core/settings.ts';
import type { DocSession } from './service.ts';
import { RESULT_FORMATS, writeResult, type ResultFormat } from './resultFile.ts';
import { showError, showInfo, showPick, showInput } from '../ui/messages.ts';

export interface ExportResultDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
}

const sizeText = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

/** Asks what to write and where, and writes result set `setId` of the editor's last run. */
export async function exportResultSet(deps: ExportResultDeps, session: DocSession | undefined, setId: number | undefined, viewedRows?: number): Promise<void> {
  const run = session?.run;
  if (!session || !run || session.queryId === undefined) return void showInfo('Run a query first: there are no results to export.');
  const sets = run.sets.filter((s) => s !== undefined);
  if (sets.length === 0) return void showInfo('This run has no result set to export.');
  if (run.status === 'running') return void showInfo('Wait for the query to finish, or cancel it, before exporting.');

  let set = sets.find((s) => s.id === setId);
  if (!set) {
    if (sets.length === 1) set = sets[0];
    else {
      const pick = await showPick(
        sets.map((s) => ({ label: vscode.l10n.t('Result {0}', s.id + 1), description: vscode.l10n.t('{0} rows · {1} columns', s.rows.toLocaleString('en'), s.columns.length), set: s })),
        { placeHolder: vscode.l10n.t('Result set to export') },
      );
      if (!pick) return;
      set = pick.set;
    }
  }
  const chosen = set;
  const total = viewedRows ?? chosen.rows;
  const profile = deps.store.get(session.conn);

  const format = await showPick(
    RESULT_FORMATS.map((f) => ({ label: f.label, description: f.description, format: f.value, extension: f.extension })),
    { placeHolder: vscode.l10n.t('Export {0} rows as…', total.toLocaleString('en')), matchOnDescription: true },
  );
  if (!format) return;

  let table = 'result';
  if (format.format === 'sql') {
    const name = await showInput({ title: vscode.l10n.t('Export as INSERT statements'), prompt: vscode.l10n.t('Name of the table the rows go into'), value: table, validateInput: (v) => (v.trim() === '' ? vscode.l10n.t('A name is required') : undefined) });
    if (name === undefined) return;
    table = name.trim();
  }

  const base = path.basename(session.uri.path).replace(/\.[^.]*$/, '') || 'results';
  const folder = vscode.workspace.getWorkspaceFolder(session.uri)?.uri ?? vscode.Uri.file(path.dirname(session.uri.fsPath));
  const target = await vscode.window.showSaveDialog({
    title: vscode.l10n.t('Export results'),
    defaultUri: vscode.Uri.joinPath(folder, `${base}${sets.length > 1 ? `-${chosen.id + 1}` : ''}.${format.extension}`),
    filters: { [vscode.l10n.t(format.label)]: [format.extension] },
  });
  if (!target) return;
  if (target.scheme !== 'file') return void showError('Results can only be exported to a file on this machine.');

  const queryId = session.queryId;
  const csv = csvSettings();
  let cancelled = false;
  try {
    const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Exporting {0} rows to {1}', total.toLocaleString('en'), path.basename(target.fsPath)), cancellable: true }, async (progress, token) => {
      token.onCancellationRequested(() => (cancelled = true));
      let last = 0;
      return writeResult({
        path: target.fsPath,
        format: format.format as ResultFormat,
        columns: chosen.columns,
        total,
        read: (start, count) => deps.manager.queryRows(queryId, chosen.id, start, count, viewedRows !== undefined),
        csv: { delimiter: ',', header: csv.header, nullText: csv.nullText, bom: false, newline: csv.newline },
        dialect: profile?.engine ?? 'pg',
        table,
        isCancelled: () => cancelled,
        progress: (rows) => {
          progress.report({ increment: total === 0 ? 0 : ((rows - last) / total) * 100 });
          last = rows;
        },
      });
    });
    if (outcome.cancelled) return void vscode.window.setStatusBarMessage(vscode.l10n.t('Export cancelled'), 3000);
    const notes = [chosen.truncated ? vscode.l10n.t('The result itself was cut at {0} rows (a limit of the query).', chosen.rows.toLocaleString('en')) : undefined, outcome.clipped ? vscode.l10n.t('Excel holds 1,048,576 rows per sheet: the rest was left out.') : undefined].filter(Boolean).join(' ');
    const open = await showInfo(vscode.l10n.t('Exported {0} rows ({1}) to {2}.{3}', outcome.rows.toLocaleString('en'), sizeText(outcome.bytes), path.basename(target.fsPath), notes ? ` ${notes}` : ''), 'Open', 'Reveal');
    if (open === 'Open') await vscode.commands.executeCommand('vscode.open', target);
    else if (open === 'Reveal') await vscode.commands.executeCommand('revealFileInOS', target);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error(`Export of results failed: ${message}`);
    void showError(vscode.l10n.t('Could not export the results: {0}', message));
  }
}
