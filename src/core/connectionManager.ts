import * as vscode from 'vscode';
import type { DefinitionInfo, DefinitionKind, TableDef } from '../ddl/model.ts';
import type { ApplyDdlResult, ApplyResult, Calls, CatalogContext, ColumnInfo, ConnectionConfig, CsvExport, CsvResult, ErrorKind, ExportJobResult, ExportJobSpec, ExportWorkerEvent, JobWorkerEvent, ForeignKeyInfo, FunctionInfo, ObjectInfo, Positioning, QueryWorkerEvent, RunLimits, RunSummary, SchemaInfo, TriggerInfo, ViewSpec, WriteOp } from '../worker/protocol.ts';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isConnectionLost } from './connectionLost.ts';
import type { ConnectionStore, SshSecret } from './connectionStore.ts';
import type { HostKeyTrust } from './hostKeys.ts';
import type { CatalogLoader } from './metadataStore.ts';
import { isServerEngine, sameTarget, toConfig, type ConnectionProfile, type SshTunnel, type TlsFiles } from './profiles.ts';
import { connectTimeoutMs, limitsOf, showSystemSchemas } from './settings.ts';
import type * as Ssh from './sshTunnel.ts';
import type { OpenTunnel, TunnelAuth } from './sshTunnel.ts';
import { WorkerError, type WorkerClient } from './workerClient.ts';
import { showInput } from '../ui/messages.ts';

export type ConnectionState =
  | { kind: 'disconnected' }
  | { kind: 'connecting' }
  | { kind: 'connected'; serverVersion: string }
  | { kind: 'error'; message: string; errorKind: ErrorKind };

/** What a tunnel needs to know of the connection it carries (a SQL profile and a Redis one both fit). */
export interface TunnelTarget {
  id: string;
  name: string;
  host: string;
  port: number;
  limits?: { timeoutSeconds?: number };
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
  }
}

export { isConnectionLost };

// Owns connection lifecycle and state; the data worker does the I/O. Also the catalog source for the metadata cache.
export class ConnectionManager implements CatalogLoader, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onDidChangeState = this.emitter.event;
  private readonly store: ConnectionStore;
  private readonly worker: WorkerClient;
  private readonly log: vscode.LogOutputChannel;
  private readonly states = new Map<string, ConnectionState>();
  private readonly opened = new Map<string, ConnectionProfile>();
  private readonly failed = new Map<string, ConnectionProfile>();
  private readonly connecting = new Map<string, Promise<void>>();
  /** How many times each connection has been opened: a call that fails can tell whether the link it used is still the current one. */
  private readonly generations = new Map<string, number>();
  /** Connections the user closed with Disconnect: nothing opens them again behind their back. */
  private readonly closedByUser = new Set<string>();
  private readonly listener: vscode.Disposable;

  private readonly ssh: { hostKeys: HostKeyTrust; file: string } | undefined;
  /** The SSH tunnels that connections go through, by connection id (a test's too). */
  private readonly tunnels = new Map<string, OpenTunnel>();

  constructor(store: ConnectionStore, worker: WorkerClient, log: vscode.LogOutputChannel, ssh?: { hostKeys: HostKeyTrust; file: string }) {
    this.store = store;
    this.worker = worker;
    this.log = log;
    this.ssh = ssh;
    this.listener = store.onDidChange(() => void this.reconcile());
  }

  /** The limits of the connection: its own where it has them, the settings where it does not. */
  limits(id: string): { maxRows: number; maxBytes: number; maxCellChars: number } {
    return limitsOf(this.store.get(id)?.limits);
  }

  state(id: string): ConnectionState {
    return this.states.get(id) ?? { kind: 'disconnected' };
  }

  /** The user asked for this connection to be closed, and has not connected it again since. */
  wasClosedByUser(id: string): boolean {
    return this.closedByUser.has(id);
  }

  connect(id: string): Promise<void> {
    this.closedByUser.delete(id);
    const pending = this.connecting.get(id);
    if (pending) return pending;
    if (this.state(id).kind === 'connected') return Promise.resolve();
    // Registered before open() runs: open() announces "connecting" synchronously, and a listener that asks to connect
    // in response must find this attempt instead of starting another one.
    const promise = Promise.resolve()
      .then(() => this.open(id))
      .finally(() => this.connecting.delete(id));
    this.connecting.set(id, promise);
    return promise;
  }

  async disconnect(id: string, byUser = false): Promise<void> {
    if (byUser) this.closedByUser.add(id);
    await this.worker.call('disconnect', { conn: id }).catch(() => {});
    this.closeTunnel(id);
    this.opened.delete(id);
    this.set(id, { kind: 'disconnected' });
  }

  /** Forgets a failure so the next attempt starts clean. The caller decides when that attempt happens. */
  reset(id: string): void {
    if (this.state(id).kind === 'error') this.set(id, { kind: 'disconnected' });
  }

  /** A number per test: a test that was cancelled may still be finishing while the next one starts, and each cleans up only its own. */
  private testSerial = 0;

  /** Opens and closes a throwaway connection, to validate a profile before saving it. */
  async test(profile: ConnectionProfile, password: string, tunnel?: SshSecret): Promise<string> {
    const conn = `test:${profile.id}:${++this.testSerial}`;
    try {
      const config = await this.configFor(conn, profile, password, tunnel);
      const { serverVersion } = await this.worker.call('connect', { conn, config });
      return serverVersion;
    } finally {
      await this.worker.call('disconnect', { conn }).catch(() => {});
      this.closeTunnel(conn);
    }
  }

  /**
   * What the data worker is given to connect with: the profile, its certificate files read, and where the SSH tunnel it goes
   * through ends (opened here, and left open for as long as the connection is).
   */
  private async configFor(conn: string, profile: ConnectionProfile, password: string, tunnelSecret?: SshSecret): Promise<ConnectionConfig> {
    const tls = await readTlsFiles(profile);
    const via = profile.ssh ? await this.tunnelFor(conn, profile, profile.ssh, tunnelSecret) : undefined;
    return toConfig(profile, password, connectTimeoutMs(), { tls, via });
  }

  async tunnelFor(conn: string, profile: TunnelTarget, ssh: SshTunnel, saved?: SshSecret): Promise<{ host: string; port: number }> {
    const open = this.tunnels.get(conn);
    if (open && !open.closed) return { host: open.host, port: open.port };
    if (!this.ssh) throw new Error(vscode.l10n.t('SSH tunnels are not available here.'));
    const { hostKeys, file } = this.ssh;
    // The SSH library is half a megabyte nobody pays for until a connection needs it: it is a bundle of its own.
    const { openTunnel } = require(file) as typeof Ssh;
    const { auth, remember } = await this.sshAuth(profile, ssh, saved);
    const tunnel = await openTunnel(ssh, auth, { host: profile.host, port: profile.port }, { timeoutMs: (profile.limits?.timeoutSeconds ?? 0) > 0 ? (profile.limits?.timeoutSeconds as number) * 1000 : connectTimeoutMs(), verify: (fingerprint) => hostKeys.verify(ssh.host, ssh.port, fingerprint) });
    // The tunnel is tracked before anything is stored: a keychain that cannot write the secret must not leave it open with nobody to close it.
    this.tunnels.set(conn, tunnel);
    tunnel.onClose(() => {
      if (this.tunnels.get(conn) === tunnel) this.tunnels.delete(conn);
    });
    // The SSH server took what was typed: now it is kept (a wrong one would only fail the same way next time). A keychain that
    // cannot write it is a warning, not a failed connection.
    try {
      await remember?.();
    } catch (err) {
      this.log.warn(`Could not save the SSH secret of ${profile.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.log.info(`SSH tunnel for ${profile.name} through ${ssh.user}@${ssh.host}:${ssh.port} is open on 127.0.0.1:${tunnel.port}`);
    return { host: tunnel.host, port: tunnel.port };
  }

  closeTunnel(conn: string): void {
    this.tunnels.get(conn)?.close();
    this.tunnels.delete(conn);
  }

  /** The key file, the passphrase or the password for the SSH server; asked for once when it is not saved (`remember` saves what was typed, once it has worked). */
  private async sshAuth(profile: TunnelTarget, ssh: SshTunnel, given?: SshSecret): Promise<{ auth: TunnelAuth; remember?: () => Promise<void> }> {
    const secret = given ?? (await this.store.getSshSecret(profile.id)) ?? {};
    if (ssh.privateKey) {
      let privateKey: string;
      try {
        privateKey = await readFile(ssh.privateKey.replace(/^~(?=[\\/])/, homedir()), 'utf8');
      } catch (err) {
        throw new Error(vscode.l10n.t('SSH tunnel: cannot read the private key {0} ({1}).', ssh.privateKey, err instanceof Error ? err.message : String(err)));
      }
      let passphrase = secret.passphrase;
      let typed: string | undefined;
      if (passphrase === undefined && /ENCRYPTED/.test(privateKey)) {
        passphrase = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Passphrase of the key {0}', ssh.privateKey), password: true, ignoreFocusOut: true });
        if (passphrase === undefined) throw new CancelledError();
        typed = passphrase;
      }
      return { auth: { privateKey, ...(passphrase ? { passphrase } : {}) }, ...(typed === undefined ? {} : { remember: () => this.store.setSshSecret(profile.id, { ...secret, passphrase: typed }) }) };
    }
    let password = secret.password;
    let typed: string | undefined;
    if (password === undefined) {
      password = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Password of {0}@{1} (the SSH server)', ssh.user, ssh.host), password: true, ignoreFocusOut: true });
      if (password === undefined) throw new CancelledError();
      typed = password;
    }
    return { auth: { password }, ...(typed === undefined ? {} : { remember: () => this.store.setSshSecret(profile.id, { ...secret, password: typed }) }) };
  }

  workerExited(reason: string): void {
    this.log.error(reason);
    for (const [id, state] of this.states) {
      if (state.kind === 'connected' || state.kind === 'connecting') this.set(id, { kind: 'error', message: reason, errorKind: 'other' });
    }
    this.opened.clear();
  }

  databases(conn: string): Promise<string[]> {
    return this.run(conn, () => this.worker.call('databases', { conn }).then((r) => r.databases));
  }

  schemas(conn: string): Promise<SchemaInfo[]> {
    return this.run(conn, () => this.worker.call('schemas', { conn, includeSystem: showSystemSchemas() }).then((r) => r.schemas));
  }

  objects(conn: string, schema: string): Promise<ObjectInfo[]> {
    return this.run(conn, () => this.worker.call('objects', { conn, schema }).then((r) => r.objects));
  }

  columns(conn: string, schema: string, object: string): Promise<ColumnInfo[]> {
    return this.run(conn, () => this.worker.call('columns', { conn, schema, object }).then((r) => r.columns));
  }

  context(conn: string): Promise<CatalogContext> {
    return this.run(conn, () => this.worker.call('context', { conn }));
  }

  functions(conn: string, schema: string): Promise<FunctionInfo[]> {
    return this.run(conn, () => this.worker.call('functions', { conn, schema }).then((r) => r.functions));
  }

  foreignKeys(conn: string, schema: string, object: string): Promise<ForeignKeyInfo[]> {
    return this.run(conn, () => this.worker.call('foreignKeys', { conn, schema, object }).then((r) => r.keys));
  }

  triggers(conn: string, schema: string): Promise<TriggerInfo[]> {
    return this.run(conn, () => this.worker.call('triggers', { conn, schema }).then((r) => r.triggers));
  }

  // What scripts and the table designer read: asked every time, never cached, so they see the table as it is now.
  tableDefinition(conn: string, schema: string, object: string): Promise<TableDef> {
    return this.run(conn, () => this.worker.call('tableDefinition', { conn, schema, object }).then((r) => r.table));
  }

  definition(conn: string, schema: string, name: string, kind: DefinitionKind, id?: string): Promise<DefinitionInfo> {
    return this.run(conn, () => this.worker.call('definition', { conn, schema, name, kind, objectId: id }));
  }

  /** Runs DDL in one transaction. It is not retried after a lost connection: a statement may or may not have been applied. */
  async applyDdl(conn: string, statements: string[]): Promise<ApplyDdlResult> {
    await this.connect(conn);
    return this.worker.call('applyDdl', { conn, statements });
  }

  // Table sessions: opening one goes through `run` (it may have to connect); the calls after that talk to the session directly.
  openTable(conn: string, schema: string, table: string, maxCellChars: number): Promise<Calls['openTable']['result']> {
    return this.run(conn, () => this.worker.call('openTable', { conn, schema, table, maxCellChars }));
  }

  window(session: number, start: number, count: number): Promise<Calls['window']['result']> {
    return this.worker.call('window', { session, start, count });
  }

  /** Looks at the table another way (sorted, filtered). The session keeps the view it had when the server does not accept this one. */
  setView(session: number, spec: ViewSpec): Promise<Positioning> {
    return this.worker.call('setView', { session, sort: spec.sort, filter: spec.filter }).then((r) => r.positioning);
  }

  count(session: number, limit?: number): Promise<Calls['count']['result']> {
    return this.worker.call('count', { session, limit });
  }

  cell(session: number, key: string[], column: string): Promise<string | null> {
    return this.worker.call('cell', { session, key, column }).then((r) => r.value);
  }

  apply(session: number, ops: WriteOp[]): Promise<ApplyResult> {
    return this.worker.call('apply', { session, ops });
  }

  previewWrite(session: number, ops: WriteOp[]): Promise<string> {
    return this.worker.call('previewWrite', { session, ops }).then((r) => r.sql);
  }

  /** Writes the rows of the view that is on to a file; `exportId` is the number to stop it by and to tell its progress by. */
  exportCsv(session: number, exportId: number, job: CsvExport): Promise<CsvResult> {
    return this.worker.call('exportCsv', { session, export: exportId, path: job.path, columns: job.columns, options: job.options });
  }

  async cancelExport(session: number, exportId: number): Promise<void> {
    await this.worker.call('cancelExport', { session, export: exportId }).catch(() => {});
  }

  /** Writes tables and views (a table, a schema or the whole database) to files; `job` is the number to stop it by and to tell its progress by. */
  exportJob(conn: string, job: number, spec: ExportJobSpec): Promise<ExportJobResult> {
    return this.run(conn, () => this.worker.call('exportJob', { conn, job, spec }));
  }

  async cancelExportJob(job: number): Promise<void> {
    await this.worker.call('cancelExportJob', { job }).catch(() => {});
  }

  async closeSession(session: number): Promise<void> {
    await this.worker.call('closeSession', { session }).catch(() => {});
  }

  // SQL editors: each has a connection of its own, opened through `run` (it may have to connect) and closed with the editor.
  openQuery(conn: string): Promise<number> {
    return this.run(conn, () => this.worker.call('openQuery', { conn }).then((r) => r.query));
  }

  runQuery(query: number, run: number, units: string[], limits: RunLimits): Promise<RunSummary> {
    return this.worker.call('runQuery', { query, run, units, ...limits });
  }

  async cancelQuery(query: number): Promise<void> {
    await this.worker.call('cancelQuery', { query }).catch(() => {});
  }

  queryWindow(query: number, set: number, start: number, count: number, viewed = false): Promise<Calls['queryWindow']['result']> {
    return this.worker.call('queryWindow', { query, set, start, count, viewed });
  }

  /** Sorts / filters a complete result set (see the `queryView` call); resolves how many rows it shows now. */
  queryView(query: number, set: number, sort: { col: number; desc: boolean }[], find: string): Promise<number> {
    return this.worker.call('queryView', { query, set, sort, find }).then((r) => r.rows);
  }

  /** Runs units on the editor's connection without disturbing its results; resolves the first cell of the last result set. */
  queryExec(query: number, units: string[]): Promise<{ ok: boolean; message?: string; value: string | null; tx?: 'none' | 'open' | 'failed' }> {
    return this.worker.call('queryExec', { query, units });
  }

  async queryMode(query: number, autoCommit: boolean): Promise<void> {
    await this.worker.call('queryMode', { query, autoCommit });
  }

  queryRows(query: number, set: number, start: number, count: number, viewed = false): Promise<(string | null)[][]> {
    return this.worker.call('queryRows', { query, set, start, count, viewed }).then((r) => r.rows);
  }

  queryCell(query: number, set: number, row: number, col: number, viewed = false): Promise<string | null> {
    return this.worker.call('queryCell', { query, set, row, col, viewed }).then((r) => r.value);
  }

  async closeQuery(query: number): Promise<void> {
    await this.worker.call('closeQuery', { query }).catch(() => {});
  }

  /** Progress of the queries that are running, as the worker reports it. */
  onQueryEvent(listener: (event: QueryWorkerEvent) => void): vscode.Disposable {
    return { dispose: this.worker.onEvent((event) => event.event === 'query' && listener(event)) };
  }

  /** How far the exports that are running have got, as the worker reports it. */
  onExportEvent(listener: (event: ExportWorkerEvent) => void): vscode.Disposable {
    return { dispose: this.worker.onEvent((event) => event.event === 'export' && listener(event)) };
  }

  /** How far the export jobs that are running have got, as the worker reports it. */
  onJobEvent(listener: (event: JobWorkerEvent) => void): vscode.Disposable {
    return { dispose: this.worker.onEvent((event) => event.event === 'job' && listener(event)) };
  }

  dispose(): void {
    this.listener.dispose();
    this.emitter.dispose();
  }

  private async open(id: string): Promise<void> {
    const profile = this.store.get(id);
    if (!profile) throw new Error(vscode.l10n.t('Unknown connection: {0}', id));
    this.set(id, { kind: 'connecting' });
    try {
      // The worker starts (and loads the driver) while the saved password is read: the two take about as long.
      void this.worker.call('warm', { engine: profile.engine }).catch(() => {});
      const { password, typed } = await this.passwordFor(profile);
      const config = await this.configFor(id, profile, password);
      const { serverVersion } = await this.worker.call('connect', { conn: id, config });
      // What was typed is kept once the server has accepted it: a mistyped password is not saved to fail the same way for ever.
      // A keychain that cannot write it is a warning, not a failed connection: the password is already doing its work.
      if (typed) {
        try {
          await this.store.setPassword(profile.id, password);
        } catch (err) {
          this.log.warn(`Could not save the password of ${profile.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      this.opened.set(id, profile);
      this.failed.delete(id);
      this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
      this.log.info(`Connected to ${profile.name} (${serverVersion})`);
      this.set(id, { kind: 'connected', serverVersion });
    } catch (err) {
      if (err instanceof CancelledError) {
        this.set(id, { kind: 'disconnected' });
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(`Could not connect to ${profile.name}: ${message}`);
      this.closeTunnel(id);
      this.failed.set(id, profile);
      this.set(id, { kind: 'error', message, errorKind: err instanceof WorkerError ? err.kind : 'other' });
      throw err;
    }
  }

  /** The saved password, or the one the person types now (`typed`: not saved yet, see `open`). */
  private async passwordFor(profile: ConnectionProfile): Promise<{ password: string; typed: boolean }> {
    // a file has no password to ask for
    if (!isServerEngine(profile.engine)) return { password: '', typed: false };
    const stored = await this.store.getPassword(profile.id);
    if (stored !== undefined) return { password: stored, typed: false };
    const entered = await showInput({
      title: vscode.l10n.t('Connect to {0}', profile.name),
      prompt: vscode.l10n.t('Password for {0}@{1} (leave empty if none)', profile.user, profile.host),
      password: true,
      ignoreFocusOut: true,
    });
    if (entered === undefined) throw new CancelledError();
    return { password: entered, typed: true };
  }

  // One transparent reconnect when the link died while idle; anything else is the caller's problem.
  private async run<T>(conn: string, fn: () => Promise<T>): Promise<T> {
    await this.connect(conn);
    const generation = this.generations.get(conn);
    try {
      return await fn();
    } catch (err) {
      if (!isConnectionLost(err)) throw err;
      // Calls that were running together on the dead link all fail: the first one opens the connection again, and the others only
      // repeat their call on that new link (resetting it here would close the connection that was just opened under them).
      if (this.generations.get(conn) === generation) {
        this.log.warn(`Connection ${conn} was lost, reconnecting`);
        this.set(conn, { kind: 'disconnected' });
      }
      await this.connect(conn);
      return fn();
    }
  }

  // Settings changed: close what was removed or now points somewhere else.
  private async reconcile(): Promise<void> {
    for (const [id, profile] of [...this.opened]) {
      const current = this.store.get(id);
      if (!current || !sameTarget(profile, current)) await this.disconnect(id);
    }
    // A failure was about the old settings; once they change it deserves a fresh attempt.
    for (const [id, profile] of [...this.failed]) {
      const current = this.store.get(id);
      if (current && sameTarget(profile, current)) continue;
      this.failed.delete(id);
      this.reset(id);
    }
    for (const id of [...this.states.keys()]) {
      if (!this.store.get(id)) {
        this.states.delete(id);
        this.emitter.fire(id);
      }
    }
  }

  private set(id: string, state: ConnectionState): void {
    if (JSON.stringify(this.state(id)) === JSON.stringify(state)) return;
    this.states.set(id, state);
    this.emitter.fire(id);
  }
}

/** Reads the certificate files a profile names (`~` is the home folder). A file that cannot be read stops the connection, with its name in the message. */
async function readTlsFiles(profile: ConnectionProfile): Promise<TlsFiles> {
  const read = async (path: string | undefined, what: string): Promise<string | undefined> => {
    if (!path) return undefined;
    try {
      return await readFile(path.replace(/^~(?=[\/])/, homedir()), 'utf8');
    } catch (err) {
      throw new Error(vscode.l10n.t('Cannot read the {0} {1} ({2}).', what, path, err instanceof Error ? err.message : String(err)));
    }
  };
  const [ca, cert, key] = await Promise.all([read(profile.sslCa, vscode.l10n.t('CA certificate')), read(profile.sslCert, vscode.l10n.t('client certificate')), read(profile.sslKey, vscode.l10n.t('client key'))]);
  return { ...(ca ? { ca } : {}), ...(cert ? { cert } : {}), ...(key ? { key } : {}) };
}
