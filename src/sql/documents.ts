// Which connection each SQL editor runs on. The association lives here (the editor itself is a plain text document), is
// kept per workspace so a reopened .sql file remembers it, and shows in the status bar.
import * as vscode from 'vscode';
import type { ConnectionStore } from '../core/connectionStore.ts';
import { ENGINE_LABEL, type ConnectionProfile } from '../core/profiles.ts';
import { statusView } from '../shared/environment.ts';
import { showInfo, showPick } from '../ui/messages.ts';

const KEY = 'dbx.sql.bindings';
/** Files come and go: the oldest associations are forgotten past this many. */
const MAX_BINDINGS = 300;

export const docKey = (doc: vscode.TextDocument): string => doc.uri.toString();
export const isSql = (doc: vscode.TextDocument | undefined): doc is vscode.TextDocument => doc?.languageId === 'sql';

export class SqlDocuments implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<string>();
  /** A document was bound to another connection (or lost its binding); the argument is its key. */
  readonly onDidChange = this.emitter.event;
  private readonly state: vscode.Memento;
  private readonly store: ConnectionStore;
  private readonly status: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[];
  /** Insertion order is age: a binding that is set again moves to the end. */
  private bindings: Map<string, string>;

  constructor(state: vscode.Memento, store: ConnectionStore) {
    this.state = state;
    this.store = store;
    this.bindings = new Map(Object.entries(state.get<Record<string, string>>(KEY, {})));
    this.status = vscode.window.createStatusBarItem('dbx.sql.connection', vscode.StatusBarAlignment.Left, 100);
    this.status.name = 'DBX connection of this query';
    this.status.command = 'dbx.sql.selectConnection';
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      store.onDidChange(() => this.refresh()),
      this.emitter,
      this.status,
    ];
    this.refresh();
  }

  /** The connection a document runs on, when it has one that still exists. */
  connectionOf(doc: vscode.TextDocument): ConnectionProfile | undefined {
    const id = this.bindings.get(docKey(doc));
    return id === undefined ? undefined : this.store.get(id);
  }

  bind(doc: vscode.TextDocument, conn: string): void {
    const key = docKey(doc);
    this.bindings.delete(key);
    this.bindings.set(key, conn);
    while (this.bindings.size > MAX_BINDINGS) this.bindings.delete(this.bindings.keys().next().value!);
    void this.save();
    this.emitter.fire(key);
    this.refresh();
  }

  /** A document that will never come back (an untitled one that was closed) does not need its binding any more. */
  forget(doc: vscode.TextDocument): void {
    if (!this.bindings.delete(docKey(doc))) return;
    void this.save();
  }

  /** Lets the user pick one of the connections; undefined when there is none or the pick was dismissed. */
  async pick(placeHolder: string, current?: string): Promise<ConnectionProfile | undefined> {
    const profiles = this.store.list();
    if (profiles.length === 0) {
      const action = await showInfo('There are no connections yet.', 'Add Connection');
      if (action) await vscode.commands.executeCommand('dbx.connection.add');
      return undefined;
    }
    const choice = await showPick(
      profiles.map((profile) => ({
        label: profile.name,
        description: profile.id === current ? vscode.l10n.t('current') : undefined,
        detail: `${ENGINE_LABEL[profile.engine]} · ${profile.engine === 'sqlite' ? profile.database : `${profile.user}@${profile.host}:${profile.port}/${profile.database}`}`,
        profile,
      })),
      { placeHolder, matchOnDetail: true },
    );
    return choice?.profile;
  }

  /** The connection of a document: its own, or the only one there is, or the one the user picks now. */
  async ensure(doc: vscode.TextDocument): Promise<ConnectionProfile | undefined> {
    const bound = this.connectionOf(doc);
    if (bound) return bound;
    const profiles = this.store.list();
    const chosen = profiles.length === 1 ? profiles[0] : await this.pick('Connection to run this query on');
    if (chosen) this.bind(doc, chosen.id);
    return chosen;
  }

  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private save(): Thenable<void> {
    return this.state.update(KEY, Object.fromEntries(this.bindings));
  }

  private refresh(): void {
    const doc = vscode.window.activeTextEditor?.document;
    const sql = isSql(doc);
    void vscode.commands.executeCommand('setContext', 'dbx.sqlEditor', sql);
    if (!sql) {
      this.status.hide();
      return;
    }
    const profile = this.connectionOf(doc);
    const view = profile ? statusView(profile) : undefined;
    this.status.text = view ? `$(${view.icon}) ${view.text}` : `$(database) ${vscode.l10n.t('Select connection')}`;
    // A connection that is red or asks before it changes anything is flagged the way VS Code flags an error or a warning, so it is seen at a glance.
    this.status.backgroundColor = view?.severity ? new vscode.ThemeColor(view.severity === 'error' ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground') : undefined;
    const guard = profile?.readOnly ? ` ${vscode.l10n.t('Read only: only queries run.')}` : profile?.confirmWrites ? ` ${vscode.l10n.t('Anything that changes data is asked about first.')}` : '';
    this.status.tooltip = profile
      ? `${vscode.l10n.t('Queries in this editor run on {0} ({1}). Click to change.', profile.name, ENGINE_LABEL[profile.engine])}${guard}`
      : vscode.l10n.t('Choose the DBX connection queries in this editor run on.');
    this.status.show();
  }
}
