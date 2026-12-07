import type * as vscode from 'vscode';
import { ChangeSet, type Entry } from './changes.ts';
import type { TableController } from './controller.ts';
import type { TableTarget } from './uri.ts';
import type { Problem } from './validate.ts';

/**
 * A table opened for editing. The pending changes live here, not in the page (which is thrown away whenever its tab is
 * hidden) and not in the controller (which belongs to one webview): VS Code asks the document to save, revert and back up.
 */
export class TableDocument implements vscode.CustomDocument {
  readonly uri: vscode.Uri;
  readonly target: TableTarget;
  readonly changes = new ChangeSet();
  /** What was wrong with pending rows the last time they were checked or saved. */
  problems: Problem[] = [];
  /** The viewer showing this document, while there is one. */
  controller: TableController | undefined;
  /** Bumps on every save and revert: edits from before cannot be undone any more (the database has moved on). */
  generation = 0;

  constructor(uri: vscode.Uri, target: TableTarget) {
    this.uri = uri;
    this.target = target;
  }

  /** Undo or redo: puts entries back, unless a save happened since. Returns whether it did. */
  replay(entries: Entry[], generation: number): boolean {
    if (generation !== this.generation) return false;
    this.changes.set(entries);
    const touched = new Set(entries.map((e) => `${e.kind}:${e.id}`));
    this.problems = this.problems.filter((p) => !touched.has(`${p.ref.kind}:${p.ref.id}`));
    this.controller?.sendChanges(entries);
    return true;
  }

  dispose(): void {}
}
