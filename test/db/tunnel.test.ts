// Real servers reached through an SSH tunnel: the connection DBX builds from a profile with `ssh`, against the dev containers
// (skipped when they are not running). The SSH server is a real one (ssh2) on this machine; it counts what it carried.
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import ssh2 from 'ssh2';
import { devEnv } from '../../bench/env.ts';
import { openTunnel } from '../../src/core/sshTunnel.ts';
import { toConfig, parseProfile, type ConnectionProfile } from '../../src/core/profiles.ts';
import { connectMssql } from '../../src/worker/mssqlConnection.ts';
import { connectMysql } from '../../src/worker/mysqlConnection.ts';
import { connectPg } from '../../src/worker/pgConnection.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import type { ConnectionConfig } from '../../src/worker/protocol.ts';

const { Server, utils } = ssh2;

const up = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 1500 });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
    s.once('timeout', () => (s.destroy(), resolve(false)));
  });

// ssh2's ed25519 generator drops the leading zero bytes of the public key, so when the key starts with 0x00 (1 in
// 256) it produces a key its own parser refuses. Try again in that case: the next one parses.
function hostKeyPair(): { private: string } {
  for (;;) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

async function sshServer(): Promise<{ port: number; carried: () => number; close: () => void }> {
  const pair = hostKeyPair();
  let bytes = 0;
  const clients = new Set<{ end(): void }>();
  const sockets = new Set<net.Socket>();
  const server = new Server({ hostKeys: [pair.private] }, (client) => {
    clients.add(client);
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'jump' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])));
    client.on('ready', () =>
      client.on('tcpip', (accept, _reject, info) => {
        const stream = accept();
        const socket = net.connect(info.destPort, info.destIP);
        sockets.add(socket);
        socket.on('data', (d) => (bytes += d.length));
        stream.pipe(socket).pipe(stream);
        socket.on('error', () => stream.close());
        stream.on('error', () => socket.destroy());
      }),
    );
    client.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, carried: () => bytes, close: () => (server.close(), clients.forEach((c) => c.end()), sockets.forEach((s) => s.destroy())) };
}

interface Case {
  name: string;
  port: number;
  profile: Record<string, unknown>;
  password: string;
  connect: (c: ConnectionConfig) => Promise<DbConnection>;
}

const env = (() => {
  try {
    return devEnv();
  } catch {
    return undefined;
  }
})();

const cases: Case[] = env
  ? [
      { name: 'postgres', port: 55432, profile: { engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, connect: connectPg },
      { name: 'sql server', port: 41433, profile: { engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, connect: connectMssql },
      // MySQL 8.4 has TLS on by default with a certificate of its own: through the tunnel it is encrypted, not verified, and the driver
      // is given the server's name and a socket to the tunnel (the `stream` path).
      { name: 'mysql', port: 43306, profile: { engine: 'mysql', host: 'localhost', port: 43306, database: 'dbx', user: 'root', ssl: 'no-verify' }, password: env.DBX_MYSQL_PASSWORD, connect: connectMysql },
    ]
  : [];

for (const c of cases) {
  test(`${c.name}: connects through the tunnel and everything goes through it`, async (t) => {
    if (!(await up(c.port))) return t.skip('the dev container is not running');
    const bastion = await sshServer();
    const parsed = parseProfile({ name: c.name, ...c.profile, ssh: { host: '127.0.0.1', port: bastion.port, user: 'jump' } });
    assert.ok(parsed.ok);
    const profile: ConnectionProfile = parsed.profile;
    const tunnel = await openTunnel(profile.ssh!, { password: 'pw' }, { host: profile.host === 'localhost' ? '127.0.0.1' : profile.host, port: profile.port }, { timeoutMs: 5000, verify: async () => true });
    let conn: DbConnection | undefined;
    try {
      const config = toConfig(profile, c.password, 15_000, { via: { host: tunnel.host, port: tunnel.port } });
      assert.equal(config.host, '127.0.0.1');
      assert.equal(config.port, tunnel.port);
      assert.notEqual(config.port, profile.port);
      conn = await c.connect(config);
      assert.ok(conn.serverVersion.length > 0);
      const schemas = await conn.schemas(false);
      assert.ok(schemas.length > 0, 'the catalog is readable through the tunnel');
      assert.ok(bastion.carried() > 0, 'the bytes went through the SSH server');
    } finally {
      await conn?.close().catch(() => undefined);
      tunnel.close();
      bastion.close();
    }
  });
}

test('a tunnel to a closed port fails the connection with an error, not a hang', async (t) => {
  if (!env || !(await up(55432))) return t.skip('the dev container is not running');
  const bastion = await sshServer();
  // the SSH server accepts the forward and then the target refuses: the driver must see the connection end
  const tunnel = await openTunnel({ host: '127.0.0.1', port: bastion.port, user: 'jump' }, { password: 'pw' }, { host: '127.0.0.1', port: 1 }, { timeoutMs: 5000, verify: async () => true });
  try {
    const config: ConnectionConfig = { engine: 'pg', host: tunnel.host, port: tunnel.port, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx', connectTimeoutMs: 4000 };
    await assert.rejects(connectPg(config));
  } finally {
    tunnel.close();
    bastion.close();
  }
});
