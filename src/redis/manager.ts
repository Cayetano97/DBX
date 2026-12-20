import { tr } from '../shared/translate.ts';
// The Redis connections that are open: when each is connected, its session (loaded from a bundle of its own the first time one is needed), its password
// and SSH tunnel. The SQL side has its own manager and a data worker; Redis needs neither, so this is smaller and talks to the server from the extension host.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { CancelledError, type ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore, SshSecret } from '../core/connectionStore.ts';
import { connectTimeoutMs } from '../core/settings.ts';
import { sameRedisTarget, type RedisProfile } from './profile.ts';
import type * as Impl from './session.ts';
import type { RedisConnectOptions, RedisSession } from './session.ts';
import { showInput } from '../ui/messages.ts';

export type RedisState =
  | { kind: 'disconnected' }
  | { kind: 'connecting' }
  | { kind: 'connected'; serverVersion: string; mode: string }
  | { kind: 'error'; message: string };

export class RedisManager implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onDidChangeState = this.emitter.event;
  private readonly states = new Map<string, RedisState>();
  private readonly sessions = new Map<string, RedisSession>();
  private readonly opened = new Map<string, RedisProfile>();
  private readonly connecting = new Map<string, Promise<RedisSession>>();
  private readonly listener: vscode.Disposable;
  private module: typeof Impl | undefined;
  /** A number per test: a cancelled test may still be finishing while the next one starts. */
  private testSerial = 0;

  private readonly store: ConnectionStore;
  private readonly connections: ConnectionManager;
  private readonly log: vscode.LogOutputChannel;
  /** The bundle with ioredis in it (dist/redis.js), loaded when a Redis connection first opens. */
  private readonly file: string;

  constructor(store: ConnectionStore, connections: ConnectionManager, log: vscode.LogOutputChannel, file: string) {
    this.store = store;
    this.connections = connections;
    this.log = log;
    this.file = file;
    this.listener = store.onDidChange(() => void this.reconcile());
  }

  state(id: string): RedisState {
    return this.states.get(id) ?? { kind: 'disconnected' };
  }

  profile(id: string): RedisProfile | undefined {
    return this.store.getRedis(id);
  }

  /** The open session of a connection, opening it first when it is not. */
  session(id: string): Promise<RedisSession> {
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

  /** Connects and closes again, to validate a profile before it is saved. */
  async test(profile: RedisProfile, password: string, tunnel?: SshSecret): Promise<string> {
    const conn = `test:${profile.id}:${++this.testSerial}`;
    try {
      const session = await this.module_().RedisSession.connect(await this.optionsFor(conn, profile, password, tunnel));
      const version = `${session.version}${session.mode === 'standalone' ? '' : ` ${session.mode}`}`;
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
    // The Redis library is not paid for by anyone who does not use Redis.
    return (this.module ??= require(this.file) as typeof Impl);
  }

  private async open(id: string): Promise<RedisSession> {
    const profile = this.store.getRedis(id);
    if (!profile) throw new Error(tr('Unknown connection: {0}', id));
    this.set(id, { kind: 'connecting' });
    let prompted = false;
    try {
      let password = await this.store.getPassword(profile.id);
      if (password === undefined) {
        password = await showInput({ title: vscode.l10n.t('Connect to {0}', profile.name), prompt: vscode.l10n.t('Password for {0} (leave empty if none)', `${profile.user ? `${profile.user}@` : ''}${profile.host}`), password: true, ignoreFocusOut: true });
        if (password === undefined) throw new CancelledError();
        prompted = true;
        await this.store.setPassword(profile.id, password);
      }
      const options = await this.optionsFor(id, profile, password);
      const session = await this.module_().RedisSession.connect(options);
      this.sessions.set(id, session);
      this.opened.set(id, profile);
      const serverVersion = `${session.version}${session.mode === 'standalone' ? '' : ` ${session.mode}`}`;
      this.log.info(`Connected to ${profile.name} (Redis ${serverVersion})`);
      this.set(id, { kind: 'connected', serverVersion, mode: session.mode });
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

  private async optionsFor(conn: string, profile: RedisProfile, password: string, tunnelSecret?: SshSecret): Promise<RedisConnectOptions> {
    const via = profile.ssh ? await this.connections.tunnelFor(conn, profile, profile.ssh, tunnelSecret) : undefined;
    const mode = profile.ssl ?? 'disable';
    let tls: RedisConnectOptions['tls'];
    if (mode !== 'disable') {
      const [ca, cert, key] = await Promise.all([readPem(profile.sslCa, tr('CA certificate')), readPem(profile.sslCert, tr('client certificate')), readPem(profile.sslKey, tr('client key'))]);
      // through a tunnel the address is local but the certificate is the server's: it is checked against the name that was typed
      tls = { rejectUnauthorized: mode === 'verify', ...(ca ? { ca } : {}), ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(via && !/^\d+\.\d+\.\d+\.\d+$/.test(profile.host) ? { servername: profile.host } : {}) };
    }
    return { host: via?.host ?? profile.host, port: via?.port ?? profile.port, user: profile.user, password, db: profile.database, connectTimeoutMs: connectTimeoutMs(), ...(tls ? { tls } : {}) };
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
      const current = this.store.getRedis(id);
      if (!current || !sameRedisTarget(profile, current)) {
        this.drop(id);
        this.set(id, { kind: 'disconnected' });
      } else this.opened.set(id, current);
    }
    for (const id of [...this.states.keys()]) {
      const current = this.store.getRedis(id);
      if (!current) {
        this.states.delete(id);
        this.emitter.fire(id);
      } else if (this.state(id).kind === 'error') this.set(id, { kind: 'disconnected' });
    }
  }

  private set(id: string, state: RedisState): void {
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
