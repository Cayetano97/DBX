import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import { showWarning, showInfo } from '../ui/messages.ts';

const keyOf = (host: string, port: number): string => `dbx.sshHostKey.${host.toLowerCase()}:${port}`;

/**
 * The SSH servers whose key was accepted, as `known_hosts` does: the first key seen is asked about (with its fingerprint, to
 * compare with what the server's owner publishes), and a key that later differs is refused unless it is accepted again, since
 * that is what somebody standing between DBX and the server looks like.
 */
export class HostKeyTrust {
  private readonly memento: vscode.Memento;

  constructor(memento: vscode.Memento) {
    this.memento = memento;
  }

  async verify(host: string, port: number, fingerprint: string): Promise<boolean> {
    const key = keyOf(host, port);
    const known = this.memento.get<string>(key);
    if (known === fingerprint) return true;
    const where = `${host}:${port}`;
    const answer = known
      ? await showWarning(
          tr('The key of the SSH server {0} has changed.', where),
          { modal: true, detail: tr('It was {0}\nIt is now {1}\n\nThe server may have been reinstalled, or someone may be between you and it. Only trust the new key if you know it changed.', known, fingerprint) },
          'Trust New Key',
        )
      : await showInfo(
          tr('Connect through the SSH server {0}?', where),
          { modal: true, detail: tr('This is the first connection to it. Its key is\n{0}\n\nCheck it against what the server\'s owner gives you; it is remembered, and asked about again only if it changes.', fingerprint) },
          'Trust',
        );
    if (!answer) return false;
    await this.memento.update(key, fingerprint);
    return true;
  }
}
