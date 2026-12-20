import { tr } from '../shared/translate.ts';
// The MongoDB connections that are open: when each is connected, its session (loaded from a bundle of its own the first time one is needed), its password
// and SSH tunnel. Like Redis, MongoDB needs no data worker: the driver runs in the extension host.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { CancelledError, type ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import { connectTimeoutMs } from '../core/settings.ts';
import { hostList, sameMongoTarget, type MongoProfile } from './profile.ts';
import type * as Impl from './session.ts';
import type { MongoConnectOptions, MongoSession } from './session.ts';
import { showInput } from '../ui/messages.ts';

export type MongoState =
  | { kind: 'disconnected' }
  | { kind: 'connecting' }
  | { kind: 'connected'; serverVersion: string; topology: string }
  | { kind: 'error'; message: string };

export class MongoManager implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onDidChangeState = this.emitter.event;
  private readonly states = new Map<string, MongoState>();
  private readonly sessions = new Map<string, MongoSession>();
  private readonly opened = new Map<string, MongoProfile>();
  private readonly connecting = new Map<string, Promise<MongoSession>>();
  private readonly listener: vscode.Disposable;
  private module: typeof Impl | undefined;
  /** A number per test: a cancelled test may still be finishing while the next one starts. */
  private testSerial = 0;

  private readonly store: ConnectionStore;
  private readonly connections: ConnectionManager;
  private readonly log: vscode.LogOutputChannel;
  /** The bundle with the driver in it (dist/mongo.js), loaded when a MongoDB connection first opens. */
  private readonly file: string;

  constructor(store: ConnectionStore, connections: ConnectionManager, log: vscode.LogOutputChannel, file: string) {
    this.store = store;
    this.connections = connections;
    this.log = log;
    this.file = file;
    this.listener = store.onDidChange(() => void this.reconcile());
  }

  state(id: string): MongoState {
    return this.states.get(id) ?? { kind: 'disconnected' };
  }

  profile(id: string): MongoProfile | undefined {
    return this.store.getMongo(id);
  }

  /** The open session of a connection, opening it first when it is not. */
  session(id: string): Promise<MongoSession> {
    const open = this.sessions.get(id);
    if (open?.alive) return Promise.resolve(open);
    if (open) this.drop(id);
    const pending = this.connecting.get(id);
    if (pending) return pending;
    const promise = this.open(id).finally(() => this.connecting.delete(id));
    this.connecting.set(id, promise);
    return promise;
  }

  async connect(id: string): Promise<void> {
    await this.session(id);
  }

  async disconnect(id: string): Promise<void> {
    this.drop(id);
    this.set(id, { kind: 'disconnected' });
  }

  /** Forgets a failure so the next attempt starts clean. */
  reset(id: string): void {
    if (this.state(id).kind === 'error') this.set(id, { kind: 'disconnected' });
  }

  /** Connects and closes again, to validate a profile before it is saved. Gives the server's version. */
  async test(profile: MongoProfile, password: string, tunnel?: SshSecret): Promise<string> {
    const conn = `test:${profile.id}:${++this.testSerial}`;
    try {
      const session = await this.module_().MongoSession.connect(await this.optionsFor(conn, profile, password, tunnel));
      const version = `${session.info.version}${session.info.topology === 'standalone' ? '' : ` · ${session.info.topology}`}`;
      await session.close();
      return version;
    } finally {
      this.connections.closeTunnel(conn);
    }
  }

  dispose(): void {
    this.listener.dispose();
    for (const id of [...this.sessions.keys()]) this.drop(id);
    this.emitter.dispose();
  }

  private module_(): typeof Impl {
    // The MongoDB driver is not paid for by anyone who does not use MongoDB.
    return (this.module ??= require(this.file) as typeof Impl);
  }

  private async open(id: string): Promise<MongoSession> {
    const profile = this.store.getMongo(id);
    if (!profile) throw new Error(tr('Unknown connection: {0}', id));
    this.set(id, { kind: 'connecting' });
    let prompted = false;
    try {
      let password = profile.user ? await this.store.getPassword(profile.id) : '';
      if (password === undefined) {
        password = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Password for {0}@{1}', profile.user, profile.host), password: true, ignoreFocusOut: true });
        if (password === undefined) throw new CancelledError();
        prompted = true;
        await this.store.setPassword(profile.id, password);
      }
      const options = await this.optionsFor(id, profile, password);
      const session = await this.module_().MongoSession.connect(options);
      this.sessions.set(id, session);
      this.opened.set(id, profile);
      const serverVersion = session.info.version;
      this.log.info(`Connected to ${profile.name} (MongoDB ${serverVersion}, ${session.info.topology})`);
      this.set(id, { kind: 'connected', serverVersion, topology: session.info.topology });
      return session;
    } catch (err) {
      this.connections.closeTunnel(id);
      if (err instanceof CancelledError) {
        this.set(id, { kind: 'disconnected' });
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      // a password that was just typed and was refused is not kept: the next attempt asks again
      if (prompted && (err as { auth?: boolean }).auth) await this.store.setPassword(profile.id, '').catch(() => undefined);
      this.log.error(`Could not connect to ${profile.name}: ${message}`);
      this.set(id, { kind: 'error', message });
      throw err;
    }
  }

  private async optionsFor(conn: string, profile: MongoProfile, password: string, tunnelSecret?: SshSecret): Promise<MongoConnectOptions> {
    const first = profile.host.split(',')[0].trim();
    const via = profile.ssh ? await this.connections.tunnelFor(conn, { id: profile.id, name: profile.name, host: first.replace(/:\d+$/, ''), port: /:(\d+)$/.exec(first) ? Number(/:(\d+)$/.exec(first)?.[1]) : profile.port }, profile.ssh, tunnelSecret) : undefined;
    const mode = profile.ssl ?? 'disable';
    let tls: MongoConnectOptions['tls'];
    if (mode !== 'disable') {
      const [ca, cert, key] = await Promise.all([readPem(profile.sslCa, tr('CA certificate')), readPem(profile.sslCert, tr('client certificate')), readPem(profile.sslKey, tr('client key'))]);
      tls = { rejectUnauthorized: mode === 'verify', ...(ca ? { ca } : {}), ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(via ? { servername: first.replace(/:\d+$/, '') } : {}) };
    }
    return {
      hosts: via ? `${via.host}:${via.port}` : hostList(profile),
      srv: Boolean(profile.srv),
      user: profile.user,
      password,
      ...(profile.authSource ? { authSource: profile.authSource } : {}),
      ...(profile.replicaSet ? { replicaSet: profile.replicaSet } : {}),
      // through a tunnel there is one way in; a replica set's members would be looked for at addresses the tunnel does not lead to
      ...(via ? { direct: true } : {}),
      ...(tls ? { tls } : {}),
      connectTimeoutMs: connectTimeoutMs(),
    };
  }

  private drop(id: string): void {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    this.opened.delete(id);
    if (session) void session.close();
    this.connections.closeTunnel(id);
  }

  // Settings changed: close what was removed or now points somewhere else.
  private async reconcile(): Promise<void> {
    for (const [id, profile] of [...this.opened]) {
      const current = this.store.getMongo(id);
      if (!current || !sameMongoTarget(profile, current)) {
        this.drop(id);
        this.set(id, { kind: 'disconnected' });
      } else this.opened.set(id, current);
    }
    for (const id of [...this.states.keys()]) {
      const current = this.store.getMongo(id);
      if (!current) {
        this.states.delete(id);
        this.emitter.fire(id);
      } else if (this.state(id).kind === 'error') this.set(id, { kind: 'disconnected' });
    }
  }

  private set(id: string, state: MongoState): void {
    if (JSON.stringify(this.state(id)) === JSON.stringify(state)) return;
    this.states.set(id, state);
    this.emitter.fire(id);
  }
}

async function readPem(path: string | undefined, what: string): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    return await readFile(path.replace(/^~(?=[\\/])/, homedir()), 'utf8');
  } catch (err) {
    throw new Error(tr('Cannot read the {0} {1} ({2}).', what, path, err instanceof Error ? err.message : String(err)));
  }
}
