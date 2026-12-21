// Certificate files and the name the certificate is checked against, on a PostgreSQL that has TLS with a private CA.
// Needs DBX_TLS_DIR (a folder with ca.pem, a server certificate for db.internal / localhost signed by it) and DBX_TLS_PORT
// (that server, user dbx, password certpw, database dbx); skipped without them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { test } from 'node:test';
import ssh2 from 'ssh2';
import { openTunnel } from '../../src/core/sshTunnel.ts';
import { connectPg } from '../../src/worker/pgConnection.ts';
import type { ConnectionConfig } from '../../src/worker/protocol.ts';

const { Server, utils } = ssh2;
const dir = process.env.DBX_TLS_DIR;
const port = Number(process.env.DBX_TLS_PORT ?? 0);
const ca = dir ? readFileSync(`${dir}/ca.pem`, 'utf8') : '';

const base = (extra: Partial<ConnectionConfig>): ConnectionConfig => ({ engine: 'pg', host: 'localhost', port, user: 'dbx', password: 'certpw', database: 'dbx', ssl: 'verify', connectTimeoutMs: 5000, ...extra });

async function ok(config: ConnectionConfig): Promise<void> {
  const conn = await connectPg(config);
  await conn.close();
}

test('verify with the CA file connects; without it the certificate is refused', async (t) => {
  if (!dir) return t.skip('DBX_TLS_DIR is not set');
  await ok(base({ tls: { ca } }));
  await assert.rejects(ok(base({})), /certificate|self.signed|unable to/i);
});

test('"no-verify" connects without the CA', async (t) => {
  if (!dir) return t.skip('DBX_TLS_DIR is not set');
  await ok(base({ ssl: 'no-verify' }));
});

test('through a tunnel the certificate is checked against the real host name, not the tunnel end', async (t) => {
  if (!dir) return t.skip('DBX_TLS_DIR is not set');
  // ssh2's ed25519 generator drops leading zero bytes, so ~1 key in 256 is one its own parser refuses: regenerate.
  let pair = utils.generateKeyPairSync('ed25519');
  while (utils.parseKey(pair.private) instanceof Error) pair = utils.generateKeyPairSync('ed25519');
  const clients = new Set<{ end(): void }>();
  const server = new Server({ hostKeys: [pair.private] }, (client) => {
    clients.add(client);
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () =>
      client.on('tcpip', (accept, _r, info) => {
        const stream = accept();
        const socket = net.connect(info.destPort, info.destIP);
        stream.pipe(socket).pipe(stream);
        socket.on('error', () => stream.close());
        stream.on('error', () => socket.destroy());
      }),
    );
    client.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tunnel = await openTunnel({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, user: 'u' }, { password: 'p' }, { host: '127.0.0.1', port }, { timeoutMs: 5000, verify: async () => true });
  try {
    // the name on the certificate: accepted
    await ok(base({ host: tunnel.host, port: tunnel.port, serverName: 'db.internal', tls: { ca } }));
    // another name: refused, even though the CA is right
    await assert.rejects(ok(base({ host: tunnel.host, port: tunnel.port, serverName: 'evil.example', tls: { ca } })), /host|altname|certificate/i);
  } finally {
    tunnel.close();
    clients.forEach((c) => c.end());
    server.close();
  }
});
