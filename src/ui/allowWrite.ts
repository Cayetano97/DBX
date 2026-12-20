import { tr } from '../shared/translate.ts';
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
    void showWarning(tr('{0} is read only: {1} was not done.', profile.name, tr(what)));
    return false;
  }
  if (!profile.confirmWrites && !destructive) return true;
  const answer = await showWarning(tr('{0} on {1}?', tr(what), guardedLabel(profile)), { modal: true, ...(detail ? { detail } : {}) }, destructive ? 'Delete' : 'Yes, go ahead');
  return answer !== undefined;
}
