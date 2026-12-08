// Whether a change may go ahead on a connection that has safety settings (Redis and MongoDB share it): not if it is read only, and only after a yes if it asks.
import * as vscode from 'vscode';
import { showWarning } from './messages.ts';

export interface Guarded {
  name: string;
  environment?: string;
  readOnly?: boolean;
  confirmWrites?: boolean;
}

export const guardedLabel = (p: Guarded): string => (p.environment ? `${p.name} (${p.environment})` : p.name);

/** `destructive` changes ask even on connections that do not ask about every change, and say "Delete" on the button. */
export async function allowWrite(profile: Guarded, what: string, detail?: string, destructive = false): Promise<boolean> {
  if (profile.readOnly) {
    void showWarning(vscode.l10n.t('{0} is read only: {1} was not done.', profile.name, vscode.l10n.t(what)));
    return false;
  }
  if (!profile.confirmWrites && !destructive) return true;
  const answer = await showWarning(vscode.l10n.t('{0} on {1}?', vscode.l10n.t(what), guardedLabel(profile)), { modal: true, ...(detail ? { detail } : {}) }, destructive ? 'Delete' : 'Yes, go ahead');
  return answer !== undefined;
}
