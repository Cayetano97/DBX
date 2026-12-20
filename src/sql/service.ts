// Running SQL from an editor: which text, on which connection, with the results going to the results view, the run into
// the history and a failure marked in the text. One session per editor; its connection to the database is its own, so
// what it SETs and the transaction it is in last from one run to the next.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CancelledError, isConnectionLost, type ConnectionManager } from '../core/connectionManager.ts';
import { isLostMessage } from '../core/connectionLost.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import { notifyAfterMs, parametersEnabled, queryTimeoutMs } from '../core/settings.ts';
import { confirmWrite, labelOf } from '../ui/confirmWrite.ts';
import { isReadOnlyStatement } from './readOnly.ts';
import type { EngineKind, QueryEvent, QueryError, RunSummary } from '../worker/protocol.ts';
import { docKey, isSql, type SqlDocuments } from './documents.ts';
import type { HistoryStore } from './history.ts';
import { applyEvent, finishRun, formatDuration, startRun, type RunModel } from './model.ts';
import { Deadline, shouldAnnounce } from './runWatch.ts';
import { changesSchema, splitScript, statementAt } from './split.ts';
import { findParameters, parameterNames, substituteParameters } from './params.ts';
import type { Transactions } from './transactions.ts';
import type { TxMode, TxState } from './txControl.ts';
import { showError, showInfo, showInput, showWarning } from '../ui/messages.ts';

/** A piece of the editor's text that is sent to the server, and where it starts in the document. */
export interface Piece {
  text: string;
  start: number;
}

/** What one SQL editor has: its connection to the database and what its last run left behind. */
export class DocSession {
  readonly key: string;
  readonly uri: vscode.Uri;
  conn: string;
  /** The worker's id for the editor's own database connection; undefined until the first run (and after it was lost). */
  queryId: number | undefined;
  runs = 0;
  run: RunModel | undefined;
  /** The pieces of the last run, to find a failure in the text again. */
  pieces: Piece[] = [];
  /** The document's version when the last run started: positions are only meaningful while it is the same. */
  version = 0;
  running = false;
  /** Cancel was pressed before the run had reached the server. */
  stopped = false;
  /** What was typed the last time the query asked for its parameters, by name: offered again the next time. */
  readonly paramValues = new Map<string, string>();
  /** What the editor's connection is in: a transaction it holds open, or one that failed (PostgreSQL). */
  tx: TxState = 'none';
  /** How the editor commits, when it was asked to differ from its connection and the settings. */
  mode: TxMode | undefined;

  constructor(uri: vscode.Uri, conn: string) {
    this.key = uri.toString();
    this.uri = uri;
    this.conn = conn;
  }
}

/** Where a run is shown. The results view is the one implementation; the service does not care what it draws. */
export interface ResultsSink {
  /** Shows the run of an editor; `editor` says which one when it has no session yet. */
  show(session: DocSession | undefined, options?: { reveal?: boolean; editor?: { key: string; title: string; conn?: string } }): void;
  event(key: string, run: number, event: QueryEvent): void;
  end(key: string, run: number, summary: RunSummary): void;
}

export interface ServiceDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  documents: SqlDocuments;
  results: ResultsSink;
  history: HistoryStore;
  log: vscode.LogOutputChannel;
  transactions: Transactions;
  /** Something that was run may have changed the tables, views or columns of this connection: its tree is out of date. */
  schemaChanged?(conn: string): void;
}

export type RunMode = 'statement' | 'all';

const flash = vscode.window.createTextEditorDecorationType({ backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground') });
const FLASH_MS = 350;

export class QueryService implements vscode.Disposable {
  readonly sessions = new Map<string, DocSession>();
  private readonly deps: ServiceDeps;
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('dbx-sql');
  private readonly subscriptions: vscode.Disposable[];

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    const { manager } = deps;
    this.subscriptions = [
      this.diagnostics,
      manager.onQueryEvent((e) => this.route(e.query, e.run, e.data)),
      manager.onDidChangeState((conn) => this.connectionChanged(conn)),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && isSql(editor.document)) {
          const doc = editor.document;
          deps.results.show(this.sessions.get(docKey(doc)), { editor: { key: docKey(doc), title: path.posix.basename(doc.uri.path) || doc.uri.path, conn: deps.documents.connectionOf(doc)?.id } });
        }
        this.updateContext();
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.closed(doc)),
      // Marks in the text are about the text as it was when the query ran.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length > 0 && this.diagnostics.has(e.document.uri)) this.diagnostics.delete(e.document.uri);
      }),
    ];
  }

  /** Whether the editor with this key is running something. */
  isRunning(key: string): boolean {
    return this.sessions.get(key)?.running === true;
  }

  /** Runs what the editor says: the selection, or the statement at the cursor, or everything. */
  async run(editor: vscode.TextEditor, mode: RunMode): Promise<DocSession | undefined> {
    const doc = editor.document;
    const profile = await this.deps.documents.ensure(doc);
    if (!profile) return undefined;
    const picked = this.pick(editor, profile.engine, mode);
    if (picked.pieces.length === 0) {
      void showInfo('There is nothing to run here.');
      return undefined;
    }
    if (picked.mark) {
      editor.setDecorations(flash, [picked.mark]);
      setTimeout(() => editor.setDecorations(flash, []), FLASH_MS);
    }
    return this.execute(doc, profile, picked.pieces, picked.source);
  }

  /** Cuts the editor's text into what is sent: a selection as a script, otherwise the statement at the cursor, or the whole text. */
  private pick(editor: vscode.TextEditor, engine: EngineKind, mode: RunMode): { pieces: Piece[]; source: string; mark?: vscode.Range } {
    const doc = editor.document;
    const selection = editor.selection;
    if (!selection.isEmpty) {
      const source = doc.getText(selection);
      const base = doc.offsetAt(selection.start);
      return { source, pieces: splitScript(source, engine).map((u) => ({ text: u.text, start: base + u.start })) };
    }
    const text = doc.getText();
    if (mode === 'all') return { source: text, pieces: splitScript(text, engine).map((u) => ({ text: u.text, start: u.start })) };
    const unit = statementAt(text, doc.offsetAt(selection.active), engine);
    if (!unit) return { source: '', pieces: [] };
    return { source: unit.text, pieces: [{ text: unit.text, start: unit.start }], mark: new vscode.Range(doc.positionAt(unit.start), doc.positionAt(unit.end)) };
  }

  /** Runs the pieces on the connection and reports to the results view; resolves when the run is over. */
  async execute(doc: vscode.TextDocument, profile: ConnectionProfile, asked: Piece[], source: string): Promise<DocSession> {
    const { manager, results } = this.deps;
    const session = this.sessionOf(doc, profile);
    if (session.running) {
      void showInfo('This editor is already running a query. Cancel it first, or wait for it to finish.');
      return session;
    }
    // `:name` and `@name` in the text are parameters: their values are asked for and written into the statements as literals
    let pieces = asked;
    if (parametersEnabled()) {
      const uses = asked.map((p) => findParameters(p.text, profile.engine));
      const names = parameterNames(uses.flat());
      if (names.length > 0) {
        const values = await this.askParameters(session, profile, names);
        if (!values) return session;
        pieces = asked.map((p, i) => ({ ...p, text: substituteParameters(p.text, uses[i], profile.engine, values) }));
      }
    }
    // A read-only connection takes queries and nothing else: what could change data or structure is refused before it is sent.
    if (profile.readOnly) {
      const refused = pieces.find((p) => !isReadOnlyStatement(p.text));
      if (refused) {
        void showError(vscode.l10n.t('{0} is read only: only queries can run on it. Refused: {1}', labelOf(profile), refused.text.trim().replace(/\s+/g, ' ').slice(0, 120)));
        return session;
      }
    }
    // A connection that asks before it changes anything is asked about the statements that are not queries, before any of them runs.
    if (profile.confirmWrites) {
      const writes = pieces.filter((p) => !isReadOnlyStatement(p.text));
      if (writes.length > 0) {
        const shown = writes.slice(0, 3).map((p) => p.text.trim().replace(/\s+/g, ' ').slice(0, 120));
        const detail = `${shown.join('\n')}${writes.length > 3 ? '\n' + vscode.l10n.t('… and {0} more', writes.length - 3) : ''}`;
        if (!(await confirmWrite(profile, writes.length === 1 ? vscode.l10n.t('Run a statement that can change data or structure') : vscode.l10n.t('Run {0} statements that can change data or structure', writes.length), detail))) return session;
      }
    }
    session.running = true;
    session.stopped = false;
    session.pieces = pieces;
    session.version = doc.version;
    const run = startRun(++session.runs, Date.now());
    session.run = run;
    this.diagnostics.delete(doc.uri);
    this.updateContext();
    results.show(session, { reveal: true });
    const started = performance.now();
    // A query that runs past the limit is stopped the way Cancel stops it; the time it was given is what the message says.
    const limitMs = queryTimeoutMs(profile.limits);
    const deadline = new Deadline(limitMs, () => void this.cancel(session.key));
    let summary: RunSummary;
    try {
      if (session.queryId === undefined) session.queryId = await manager.openQuery(profile.id);
      await this.deps.transactions.before(session, profile);
      deadline.start();
      summary = session.stopped
        ? { status: 'cancelled', ms: performance.now() - started }
        : await manager.runQuery(session.queryId, run.id, pieces.map((p) => p.text), manager.limits(profile.id));
    } catch (err) {
      if (err instanceof CancelledError) {
        // The user dismissed the password prompt: nothing ran, there is nothing to show.
        session.running = false;
        session.run = undefined;
        results.show(session);
        this.updateContext();
        return session;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.warn(`Query on ${profile.name} failed to run: ${message}`);
      if (isConnectionLost(err) || /Unknown query/.test(message)) session.queryId = undefined;
      const event: QueryEvent = { kind: 'message', statement: Math.max(0, run.statements.length - 1), text: message, severity: 'error' };
      applyEvent(run, event);
      results.event(session.key, run.id, event);
      summary = { status: 'failed', ms: performance.now() - started, error: { message, statement: Math.max(0, run.statements.length - 1) } };
    } finally {
      deadline.stop();
    }
    if (deadline.expired && summary.status === 'cancelled') {
      const seconds = Math.round(limitMs / 1000);
      const event: QueryEvent = {
        kind: 'message',
        statement: Math.max(0, run.statements.length - 1),
        text: vscode.l10n.t('Stopped: the query ran for more than {0} seconds, the limit of this connection (dbx.sql.timeoutSeconds, or "queryTimeoutSeconds" in its limits).', seconds),
        severity: 'error',
      };
      applyEvent(run, event);
      results.event(session.key, run.id, event);
    }
    // A run whose link died under it reports that as the statement's failure, not as an error: the editor's connection is gone
    // all the same, so the next run opens a new one (and the transaction it had is told to be lost, below).
    if (session.queryId !== undefined && summary.status === 'failed' && summary.error && isLostMessage(summary.error.message)) {
      void this.deps.manager.closeQuery(session.queryId);
      session.queryId = undefined;
    }
    finishRun(run, summary);
    session.running = false;
    results.end(session.key, run.id, summary);
    this.announceIfLong(profile, summary, doc, session);
    // What the statements that ran did to the transaction (a failed one did nothing, but it can have spoiled the transaction it was in).
    const ran = pieces.slice(0, summary.status === 'failed' && summary.error ? summary.error.statement : pieces.length).map((p) => p.text);
    await this.deps.transactions.after(session, profile, summary, ran).catch((err) => this.deps.log.warn(`Could not tell the transaction state of ${profile.name}: ${err instanceof Error ? err.message : String(err)}`));
    this.updateContext();
    this.afterRun(doc, session, summary, source, profile);
    return session;
  }

  /** A run that took a while and ended while the window was in the background: the notice waits for whoever comes back to it. */
  private announceIfLong(profile: ConnectionProfile, summary: RunSummary, doc: vscode.TextDocument, session: DocSession): void {
    if (!shouldAnnounce(summary.ms, notifyAfterMs(), vscode.window.state.focused)) return;
    const time = formatDuration(summary.ms);
    const text =
      summary.status === 'done'
        ? vscode.l10n.t('The query on {0} finished after {1}.', profile.name, time)
        : summary.status === 'failed'
          ? vscode.l10n.t('The query on {0} failed after {1}.', profile.name, time)
          : vscode.l10n.t('The query on {0} was stopped after {1}.', profile.name, time);
    void (async () => {
      const answer = await (summary.status === 'failed' ? showWarning : showInfo)(text, 'Show Results');
      if (answer !== 'Show Results') return;
      await vscode.window.showTextDocument(doc, { preserveFocus: false });
      this.deps.results.show(session, { reveal: true });
    })();
  }

  /** The statement a command about "this query" means: the selection, or the statement at the cursor. */
  statementOf(editor: vscode.TextEditor, engine: EngineKind): string | undefined {
    return this.pick(editor, engine, 'statement').pieces[0]?.text;
  }

  /** Asks for the value of each parameter, offering what was typed last time; undefined when the person gives up. */
  private async askParameters(session: DocSession, profile: ConnectionProfile, names: string[]): Promise<Map<string, string> | undefined> {
    const marker = profile.engine === 'mssql' ? '@' : ':';
    const values = new Map<string, string>();
    for (const [index, name] of names.entries()) {
      const value = await showInput({
        title: vscode.l10n.t('Parameters of this query ({0} of {1})', index + 1, names.length),
        prompt: vscode.l10n.t('Value of {0}{1}. Numbers, null and true/false are used as they are, anything else as text; start with = to write SQL (=now()).', marker, name),
        value: session.paramValues.get(name) ?? '',
        ignoreFocusOut: true,
      });
      if (value === undefined) return undefined;
      values.set(name, value);
      session.paramValues.set(name, value);
    }
    return values;
  }

  /** The session of this editor, if it has run anything. */
  sessionFor(doc: vscode.TextDocument): DocSession | undefined {
    return this.sessions.get(docKey(doc));
  }

  /** The session of the editor with this key (the active one by default). */
  activeSession(key?: string): DocSession | undefined {
    return key ? this.sessions.get(key) : this.sessions.get(this.activeKey() ?? '');
  }

  /** Stops the run of the editor with this key (the active one by default). */
  async cancel(key?: string): Promise<void> {
    const session = key ? this.sessions.get(key) : this.sessions.get(this.activeKey() ?? '');
    if (!session?.running) return;
    session.stopped = true;
    if (session.queryId !== undefined) await this.deps.manager.cancelQuery(session.queryId);
  }

  /** The editor's connection to the database is no longer wanted (another connection was chosen, or it closed). */
  release(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    const id = session.queryId;
    this.deps.transactions.released(session);
    session.queryId = undefined;
    if (id !== undefined) void this.deps.manager.closeQuery(id);
  }

  dispose(): void {
    for (const session of this.sessions.values()) if (session.queryId !== undefined) void this.deps.manager.closeQuery(session.queryId);
    this.sessions.clear();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  // ---- internals ----

  private sessionOf(doc: vscode.TextDocument, profile: ConnectionProfile): DocSession {
    const key = docKey(doc);
    let session = this.sessions.get(key);
    if (session && session.conn !== profile.id) {
      // Another connection: what the old one had set up does not carry over.
      this.release(key);
      session.conn = profile.id;
      session.run = undefined;
    }
    if (!session) {
      session = new DocSession(doc.uri, profile.id);
      this.sessions.set(key, session);
    }
    return session;
  }

  private activeKey(): string | undefined {
    const doc = vscode.window.activeTextEditor?.document;
    return doc ? docKey(doc) : undefined;
  }

  private route(query: number, run: number, event: QueryEvent): void {
    for (const session of this.sessions.values()) {
      if (session.queryId !== query || session.run?.id !== run) continue;
      applyEvent(session.run, event);
      this.deps.results.event(session.key, run, event);
      return;
    }
  }

  private connectionChanged(conn: string): void {
    const state = this.deps.manager.state(conn);
    if (state.kind === 'connected' || state.kind === 'connecting') return;
    // The worker closed the editors' connections along with the profile's.
    for (const session of this.sessions.values()) {
      if (session.conn !== conn) continue;
      if (session.tx !== 'none') this.deps.transactions.released(session);
      session.queryId = undefined;
    }
    this.deps.transactions.refresh();
  }

  private closed(doc: vscode.TextDocument): void {
    const key = docKey(doc);
    const session = this.sessions.get(key);
    this.diagnostics.delete(doc.uri);
    if (doc.uri.scheme === 'untitled') this.deps.documents.forget(doc);
    if (!session) return;
    this.release(key);
    this.sessions.delete(key);
    this.deps.results.show(undefined);
    this.updateContext();
  }

  private updateContext(): void {
    const key = this.activeKey();
    void vscode.commands.executeCommand('setContext', 'dbx.queryRunning', key !== undefined && this.isRunning(key));
    this.deps.transactions.refresh();
  }

  private afterRun(doc: vscode.TextDocument, session: DocSession, summary: RunSummary, source: string, profile: ConnectionProfile): void {
    const run = session.run!;
    const rows = run.sets.reduce((sum, set) => sum + (set?.rows ?? 0), 0);
    void this.deps.history.add({
      at: Date.now(),
      conn: profile.id,
      connName: profile.name,
      engine: profile.engine,
      sql: source,
      status: summary.status,
      ms: summary.ms,
      rows: run.sets.length > 0 ? rows : undefined,
      error: summary.error?.message,
    });
    if (summary.status === 'failed' && summary.error && doc.version === session.version) this.mark(doc, session, summary.error);
    // What ran before a failure counts; the statement that failed did not.
    const ran = summary.status === 'failed' && summary.error ? summary.error.statement : session.pieces.length;
    if (session.pieces.slice(0, ran).some((piece) => changesSchema(piece.text, profile.engine))) this.deps.schemaChanged?.(profile.id);
  }

  /** Puts the failure where the server says it is, or on the statement when it does not say. */
  private mark(doc: vscode.TextDocument, session: DocSession, error: QueryError & { statement: number }): void {
    const piece = session.pieces[error.statement];
    if (!piece) return;
    const start = doc.positionAt(piece.start);
    let range = new vscode.Range(start, doc.positionAt(piece.start + piece.text.length));
    if (error.position !== undefined) {
      const at = doc.positionAt(Math.min(doc.getText().length, piece.start + error.position - 1));
      range = doc.getWordRangeAtPosition(at) ?? new vscode.Range(at, at.translate(0, 1));
    } else if (error.line !== undefined) {
      const line = Math.min(doc.lineCount - 1, start.line + error.line - 1);
      const text = doc.lineAt(line);
      range = new vscode.Range(line, text.firstNonWhitespaceCharacterIndex, line, text.text.length);
    }
    const diagnostic = new vscode.Diagnostic(range, error.message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = 'DBX';
    if (error.code) diagnostic.code = error.code;
    this.diagnostics.set(doc.uri, [diagnostic]);
  }
}
