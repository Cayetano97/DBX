import * as vscode from 'vscode';
import type { ConnectionProfile } from '../core/profiles.ts';
import { showWarning } from './messages.ts';

/** `name`, or `name (environment)`: how a connection is told apart in a question about changing it. */
export const labelOf = (profile: Pick<ConnectionProfile, 'name' | 'environment'>): string => (profile.environment ? `${profile.name} (${profile.environment})` : profile.name);

/**
 * For a connection with `confirmWrites`: asks before something that changes data or structure is sent. Anything else (no such
 * setting, no connection) goes ahead without a question.
 */
export async function confirmWrite(profile: ConnectionProfile | undefined, what: string, detail?: string): Promise<boolean> {
  if (!profile?.confirmWrites) return true;
  const answer = await showWarning(vscode.l10n.t('{0} on {1}?', vscode.l10n.t(what), labelOf(profile)), { modal: true, detail }, 'Yes, go ahead');
  return answer !== undefined;
}
