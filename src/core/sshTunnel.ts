import { createHash } from 'node:crypto';
import net from 'node:net';
import ssh2 from 'ssh2';

const { Client } = ssh2;

export interface TunnelAuth {
  /** Contents of the private key file. */
  privateKey?: string;
  passphrase?: string;
  password?: string;
}

export interface TunnelSpec {
  host: string;
  port: number;
  user: string;
}

export interface OpenTunnel {
  /** Where the database driver connects: a port on this machine that leads to the target through the SSH server. */
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly closed: boolean;
  onClose(listener: () => void): void;
  close(): void;
}

/** Asked the first time an SSH server is reached, and again if its key is not the one that was trusted. */
export type VerifyHostKey = (fingerprint: string) => Promise<boolean>;

export const fingerprint = (key: Buffer): string => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** Why the tunnel failed, in the words of the person who has to fix it. */
function explain(err: Error, spec: TunnelSpec): Error {
  const text = err.message;
  const via = `${spec.host}:${spec.port}`;
  if (/authentication methods failed/i.test(text)) return new Error(`SSH tunnel: ${spec.user}@${via} refused the credentials (wrong password or key).`);
  if (/passphrase/i.test(text)) return new Error('SSH tunnel: the private key is encrypted and the passphrase is missing or wrong.');
  if (/timed out|ETIMEDOUT/i.test(text)) return new Error(`SSH tunnel: no answer from ${via}.`);
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return new Error(`SSH tunnel: ${spec.host} was not found.`);
  if (/ECONNREFUSED/i.test(text)) return new Error(`SSH tunnel: ${via} refused the connection.`);
  return new Error(`SSH tunnel: ${text}`);
}

/**
 * Opens an SSH connection and a listener on 127.0.0.1 (a port the system picks) whose every connection is carried to
 * `target` through the SSH server. The listener lives as long as the SSH connection: when that closes, so does it.
 */
export function openTunnel(spec: TunnelSpec, auth: TunnelAuth, target: { host: string; port: number }, options: { timeoutMs: number; verify: VerifyHostKey }): Promise<OpenTunnel> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const server = net.createServer();
    const sockets = new Set<net.Socket>();
    const listeners: Array<() => void> = [];
    let closed = false;
    let settled = false;

    const close = (): void => {
      if (closed) return;
      closed = true;
      server.close();
      for (const socket of sockets) socket.destroy();
      client.end();
      for (const listener of listeners) listener();
    };
    let distrusted = false;
    const fail = (err: Error): void => {
      if (settled) return close();
      settled = true;
      close();
      reject(distrusted ? new Error(`SSH tunnel: the key of ${spec.host}:${spec.port} was not trusted.`) : explain(err, spec));
    };

    client.on('error', fail);
    client.on('close', () => (settled ? close() : fail(new Error('the SSH server closed the connection'))));
    client.on('ready', () => {
      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        client.forwardOut(socket.remoteAddress ?? '127.0.0.1', socket.remotePort ?? 0, target.host, target.port, (err, stream) => {
          if (err) return void socket.destroy();
          stream.on('error', () => socket.destroy());
          stream.on('close', () => socket.destroy());
          socket.on('close', () => stream.destroy());
          socket.pipe(stream).pipe(socket);
        });
      });
      server.on('error', fail);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (settled || !address || typeof address === 'string') return;
        settled = true;
        resolve({
          host: '127.0.0.1',
          port: address.port,
          get closed() {
            return closed;
          },
          onClose: (listener) => void listeners.push(listener),
          close,
        });
      });
    });

    client.connect({
      host: spec.host,
      port: spec.port,
      username: spec.user,
      ...(auth.privateKey ? { privateKey: auth.privateKey, ...(auth.passphrase ? { passphrase: auth.passphrase } : {}) } : {}),
      ...(auth.password !== undefined && !auth.privateKey ? { password: auth.password } : {}),
      readyTimeout: options.timeoutMs,
      // A NAT or a firewall drops a quiet connection; the probe keeps it, and tells us when the other end is gone.
      keepaliveInterval: 30_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer, done: (ok: boolean) => void) => {
        options.verify(fingerprint(key)).then(
          (ok) => {
            distrusted = !ok;
            done(ok);
          },
          () => {
            distrusted = true;
            done(false);
          },
        );
      },
    });
  });
}
