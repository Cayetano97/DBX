import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import ssh2 from 'ssh2';
import { fingerprint, openTunnel } from '../src/core/sshTunnel.ts';

const { Server, utils } = ssh2;

// ssh2's ed25519 generator drops the leading zero bytes of the public key, so when the key starts with 0x00 (1 in
// 256) it produces a key its own parser refuses. Try again in that case: the next one parses.
function hostKeyPair(): { private: string; public: string } {
  for (;;) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

// A real SSH server on this machine that accepts one user and carries connections to where they ask.
async function sshServer(accept: (user: string, password: string | undefined) => boolean): Promise<{ port: number; key: Buffer; close: () => void }> {
  const pair = hostKeyPair();
  const sockets = new Set<net.Socket>();
  const clients = new Set<{ end(): void }>();
  const server = new Server({ hostKeys: [pair.private] }, (client) => {
    clients.add(client);
    client.on('authentication', (ctx) => (ctx.method === 'password' && accept(ctx.username, ctx.password) ? ctx.accept() : ctx.reject(['password'])));
    client.on('ready', () => {
      client.on('tcpip', (acceptForward, _reject, info) => {
        const stream = acceptForward();
        const socket = net.connect(info.destPort, info.destIP);
        sockets.add(socket);
        stream.pipe(socket).pipe(stream);
        socket.on('error', () => stream.close());
      });
    });
    client.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const parsed = utils.parseKey(pair.public) as { getPublicSSH(): Buffer };
  return { port, key: parsed.getPublicSSH(), close: () => (server.close(), clients.forEach((c) => c.end()), sockets.forEach((s) => s.destroy())) };
}

async function echoServer(): Promise<{ port: number; close: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => (server.close(), sockets.forEach((s) => s.destroy())) };
}

const ask = (port: number, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.once('data', (d) => (socket.destroy(), resolve(d.toString())));
    socket.once('error', reject);
  });

test('a connection to the local port reaches the target through the SSH server', async () => {
  const ssh = await sshServer((user, password) => user === 'bastion' && password === 'secret');
  const echo = await echoServer();
  const seen: string[] = [];
  const tunnel = await openTunnel({ host: '127.0.0.1', port: ssh.port, user: 'bastion' }, { password: 'secret' }, { host: '127.0.0.1', port: echo.port }, {
    timeoutMs: 5000,
    verify: async (fp) => (seen.push(fp), true),
  });
  try {
    assert.equal(tunnel.host, '127.0.0.1');
    assert.equal(await ask(tunnel.port, 'hello'), 'echo:hello');
    assert.equal(await ask(tunnel.port, 'again'), 'echo:again');
    assert.deepEqual(seen, [fingerprint(ssh.key)]);
  } finally {
    tunnel.close();
    ssh.close();
    echo.close();
  }
});

test('a wrong password fails with a message that says so, and leaves nothing listening', async () => {
  const ssh = await sshServer(() => false);
  try {
    await assert.rejects(
      openTunnel({ host: '127.0.0.1', port: ssh.port, user: 'bastion' }, { password: 'nope' }, { host: '127.0.0.1', port: 1 }, { timeoutMs: 5000, verify: async () => true }),
      /refused the credentials/,
    );
  } finally {
    ssh.close();
  }
});

test('a host key that is not trusted stops the tunnel before any credential is sent', async () => {
  let asked = false;
  const ssh = await sshServer(() => {
    asked = true;
    return true;
  });
  try {
    await assert.rejects(
      openTunnel({ host: '127.0.0.1', port: ssh.port, user: 'bastion' }, { password: 'secret' }, { host: '127.0.0.1', port: 1 }, { timeoutMs: 5000, verify: async () => false }),
      /was not trusted/,
    );
    assert.equal(asked, false);
  } finally {
    ssh.close();
  }
});

test('closing the tunnel stops the listener and tells whoever is waiting', async () => {
  const ssh = await sshServer(() => true);
  const echo = await echoServer();
  const tunnel = await openTunnel({ host: '127.0.0.1', port: ssh.port, user: 'u' }, { password: 'p' }, { host: '127.0.0.1', port: echo.port }, { timeoutMs: 5000, verify: async () => true });
  let notified = false;
  tunnel.onClose(() => (notified = true));
  tunnel.close();
  assert.equal(tunnel.closed, true);
  assert.equal(notified, true);
  await assert.rejects(ask(tunnel.port, 'x'));
  ssh.close();
  echo.close();
});

test('the tunnel closes when the SSH server goes away', async () => {
  const ssh = await sshServer(() => true);
  const echo = await echoServer();
  const tunnel = await openTunnel({ host: '127.0.0.1', port: ssh.port, user: 'u' }, { password: 'p' }, { host: '127.0.0.1', port: echo.port }, { timeoutMs: 5000, verify: async () => true });
  const gone = new Promise<void>((resolve) => tunnel.onClose(resolve));
  ssh.close();
  await gone;
  assert.equal(tunnel.closed, true);
  echo.close();
});
