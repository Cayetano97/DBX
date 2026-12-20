import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import { showWarning } from '../ui/messages.ts';

export const TURN_OFF = 'Turn Off Auto Save';
export const KEEP_ON = 'Keep It On';
export const NEVER_AGAIN = "Don't Warn Again";

/**
 * When `files.autoSave` is on, VS Code saves a dirty editor by itself, and for a table that means writing to the database: a
 * cell the moment it is edited, a row that was just added and is still blank, text that is half typed. Nothing in the editor
 * API says which saves are automatic (and the setting cannot be changed for one kind of editor), so the user is told once
 * per session and decides.
 */
export class AutoSaveWarning {
  private shown = false;

  /** The user changed something in a table. */
  onEdit(): void {
    void this.warn();
  }

  /** Lets the warning show again (tests). */
  reset(): void {
    this.shown = false;
  }

  private async warn(): Promise<void> {
    const files = vscode.workspace.getConfiguration('files');
    const mode = files.get<string>('autoSave', 'off');
    if (this.shown || mode === 'off' || !vscode.workspace.getConfiguration('dbx.table').get<boolean>('warnAutoSave', true)) return;
    this.shown = true;
    const choice = await showWarning(
      tr('VS Code auto save is on ("{0}"), so changes to tables are written to the database without you pressing Save.', mode),
      TURN_OFF,
      KEEP_ON,
      NEVER_AGAIN,
    );
    if (choice === TURN_OFF) {
      // Where the setting is set is where it is turned off.
      const inspected = files.inspect<string>('autoSave');
      const target =
        inspected?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder : inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await files.update('autoSave', 'off', target);
    } else if (choice === NEVER_AGAIN) {
      await vscode.workspace.getConfiguration('dbx.table').update('warnAutoSave', false, vscode.ConfigurationTarget.Global);
    }
  }
}
