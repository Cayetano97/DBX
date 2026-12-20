// Transactions of the SQL editors. An editor either commits each statement as it ends (auto-commit, what every engine does by default) or keeps a
// transaction open until it is told to commit or roll back (manual commit). Either way the status bar says what the editor is in, because a
// transaction that is open holds locks and is lost, silently, if the editor closes.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import { defaultTransactionMode } from '../core/settings.ts';
import type { RunSummary } from '../worker/protocol.ts';
import type { DocSession } from './service.ts';
import { BEGIN, COMMIT, PROBE, ROLLBACK, followWords, isYes, mentionsTransactions, modeLabel, type TxMode, type TxState } from './txControl.ts';
import { showError, showWarning, showInfo, showPick } from '../ui/messages.ts';

export interface TransactionDeps {
  manager: ConnectionManager;
  log: vscode.LogOutputChannel;
  /** The session of the editor that has the focus, if it has one. */
  active(): { session: DocSession; profile: ConnectionProfile } | undefined;
}

export class Transactions implements vscode.Disposable {
  private readonly deps: TransactionDeps;
  private readonly item: vscode.StatusBarItem;

  constructor(deps: TransactionDeps) {
    this.deps = deps;
    this.item = vscode.window.createStatusBarItem('dbx.sql.transaction', vscode.StatusBarAlignment.Left, 99);
    this.item.name = 'DBX transaction of this query';
    this.item.command = 'dbx.sql.transaction';
  }

  /** How the editor commits: what was chosen for it, else what its connection says, else the setting. */
  modeOf(session: DocSession, profile: ConnectionProfile): TxMode {
    return session.mode ?? profile.transactions ?? defaultTransactionMode();
  }

  /** Before a run: a transaction is begun for an editor that commits by hand and is not in one. */
  async before(session: DocSession, profile: ConnectionProfile): Promise<void> {
    const queryId = session.queryId;
    if (queryId === undefined) return;
    const manual = this.modeOf(session, profile) === 'manual';
    // Oracle's driver does not commit by itself: the editor is told which way to go
    if (profile.engine === 'oracle') await this.deps.manager.queryMode(queryId, !manual);
    if (!manual || session.tx !== 'none') return;
    const begin = BEGIN[profile.engine];
    if (!begin) return;
    const result = await this.deps.manager.queryExec(queryId, [begin]);
    if (!result.ok) throw new Error(vscode.l10n.t('Could not begin a transaction: {0}', result.message ?? vscode.l10n.t('the server refused')));
    session.tx = 'open';
    this.refresh();
  }

  /** After a run: what it did to the transaction. Engines that can be asked are asked; the others are followed by what the statements said. */
  async after(session: DocSession, profile: ConnectionProfile, summary: RunSummary, ran: string[]): Promise<void> {
    const queryId = session.queryId;
    const before = session.tx;
    const manual = this.modeOf(session, profile) === 'manual';
    if (queryId === undefined) {
      // the connection went: the server rolled the transaction back
      session.tx = 'none';
      if (before !== 'none') void showWarning(vscode.l10n.t('The connection of {0} was lost: its open transaction was rolled back.', this.nameOf(session)));
      this.refresh();
      return;
    }
    const probe = PROBE[profile.engine];
    if (profile.engine === 'pg') {
      // PostgreSQL says it after every statement, including that an error spoiled the transaction (it refuses everything until a rollback)
      // (after an error in the middle of a transaction it still says `open`: the server tells it with the next statement, so the error itself says it)
      const said = (await this.deps.manager.queryExec(queryId, [])).tx ?? 'none';
      session.tx = said === 'open' && summary.status === 'failed' ? 'failed' : said;
    } else if (summary.status === 'failed') {
      // the others go on after an error, in the transaction they were in
    } else if (probe && (manual || before !== 'none' || mentionsTransactions(profile.engine, ran))) {
      const answer = await this.deps.manager.queryExec(queryId, [probe]);
      session.tx = answer.ok ? (isYes(answer.value) ? 'open' : 'none') : before;
    } else if (!probe) {
      session.tx = followWords(profile.engine, before, ran);
    } else if (!manual && before === 'none') session.tx = 'none';
    this.refresh();
  }

  async commit(session: DocSession, profile: ConnectionProfile): Promise<void> {
    await this.end(session, profile, COMMIT[profile.engine], 'committed');
  }

  async rollback(session: DocSession, profile: ConnectionProfile): Promise<void> {
    await this.end(session, profile, ROLLBACK[profile.engine], 'rolled back');
  }

  private async end(session: DocSession, profile: ConnectionProfile, sql: string, done: string): Promise<void> {
    if (session.queryId === undefined || session.tx === 'none') return void showInfo('There is no open transaction in this editor.');
    if (session.running) return void showInfo('Wait for the query to finish first.');
    const result = await this.deps.manager.queryExec(session.queryId, [sql]);
    if (!result.ok) {
      void showError(vscode.l10n.t('The transaction could not be {0}: {1}', vscode.l10n.t(done), result.message ?? vscode.l10n.t('the server refused')));
      return;
    }
    session.tx = 'none';
    this.refresh();
    vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) Transaction {0} on {1}', vscode.l10n.t(done), profile.name), 3000);
  }

  /** The status bar item's menu: end the transaction, or change how this editor commits. */
  async menu(): Promise<void> {
    const active = this.deps.active();
    if (!active) return void showInfo('Open a SQL editor with a connection first.');
    const { session, profile } = active;
    const mode = this.modeOf(session, profile);
    const items: (vscode.QuickPickItem & { run: () => Promise<void> })[] = [];
    if (session.tx !== 'none') {
      items.push({ label: '$(check) Commit', description: 'Make the changes permanent', run: () => this.commit(session, profile) });
      items.push({ label: '$(discard) Roll back', description: 'Throw the changes away', run: () => this.rollback(session, profile) });
    }
    items.push({
      label: mode === 'auto' ? '$(lock) Switch to manual commit' : '$(git-commit) Switch to auto-commit',
      description: mode === 'auto' ? 'A transaction stays open until you commit or roll back' : 'Each statement is committed as it ends',
      run: async () => {
        if (mode === 'manual' && session.tx !== 'none') return void showWarning('Commit or roll back the open transaction before switching to auto-commit.');
        session.mode = mode === 'auto' ? 'manual' : 'auto';
        this.refresh();
      },
    });
    const pick = await showPick(items, { placeHolder: vscode.l10n.t('{0}: {1}{2}', profile.name, modeLabel(mode), session.tx === 'open' ? vscode.l10n.t(', transaction open') : session.tx === 'failed' ? vscode.l10n.t(', transaction failed') : '') });
    await pick?.run();
  }

  /** Redraws the status bar item and the context the Commit and Roll back buttons depend on. */
  refresh(): void {
    const active = this.deps.active();
    void vscode.commands.executeCommand('setContext', 'dbx.txOpen', active !== undefined && active.session.tx !== 'none');
    if (!active) return void this.item.hide();
    const { session, profile } = active;
    const mode = this.modeOf(session, profile);
    const state: TxState = session.tx;
    this.item.text =
      state === 'failed'
        ? `$(error) ${vscode.l10n.t('Transaction failed')}`
        : state === 'open'
          ? `$(circle-filled) ${vscode.l10n.t('Transaction open')}`
          : mode === 'manual'
            ? `$(lock) ${vscode.l10n.t('Manual commit')}`
            : `$(git-commit) ${vscode.l10n.t('Auto-commit')}`;
    this.item.tooltip =
      state === 'failed'
        ? vscode.l10n.t('The transaction had an error: it has to be rolled back before anything else runs. Click for the options.')
        : state === 'open'
          ? vscode.l10n.t('Changes made in this editor are not permanent until they are committed. Click to commit or roll back.')
          : mode === 'manual'
            ? vscode.l10n.t('This editor keeps a transaction open until you commit or roll back. Click to change.')
            : vscode.l10n.t('Each statement is committed as it ends. Click to switch to manual commit.');
    this.item.backgroundColor = state === 'failed' ? new vscode.ThemeColor('statusBarItem.errorBackground') : state === 'open' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.show();
  }

  /** The editor's connection to the database is about to be closed (the editor closed, or another connection was chosen). */
  released(session: DocSession): void {
    if (session.tx === 'none' || session.queryId === undefined) return;
    session.tx = 'none';
    void showWarning(vscode.l10n.t('{0} had an open transaction: its changes were not committed, and were rolled back.', this.nameOf(session)));
  }

  private nameOf(session: DocSession): string {
    return session.uri.path.split('/').pop() || vscode.l10n.t('The editor');
  }

  dispose(): void {
    this.item.dispose();
  }
}
