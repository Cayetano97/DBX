// The MCP server's door: Streamable HTTP (a POST of JSON-RPC, answered with JSON) on 127.0.0.1 only, behind a bearer token. Anything a web page could
// send is refused before the token is looked at: a page open in the browser can reach 127.0.0.1 too, and a request from one carries an Origin header and
// the name the page used for the host. No state is kept between requests. Plain Node: no VS Code.
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface McpHttpOptions {
  /** 0 asks the system for a free port. */
  port: number;
  token: string;
  /** Answers one JSON-RPC message (`undefined` for a notification). */
  handler(message: unknown): Promise<unknown | undefined>;
  log?(line: string): void;
}

export interface McpHttp {
  readonly port: number;
  close(): Promise<void>;
}

const MAX_BODY = 1 << 20;

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
const sameToken = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

/** `localhost`, `127.0.0.1` and `[::1]`, with the port of this server or none. */
function loopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const m = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i.exec(host.trim());
  return m !== null && (m[2] === undefined || Number(m[2]) === port);
}

function loopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname);
  } catch {
    return false;
  }
}

export function startMcpHttp(options: McpHttpOptions): Promise<McpHttp> {
  const log = options.log ?? (() => {});
  let bound = options.port;

  const server = http.createServer((req, res) => {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}): void => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      res.writeHead(status, { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), 'cache-control': 'no-store', ...headers });
      res.end(payload);
    };
    const rpcError = (status: number, code: number, message: string, headers?: Record<string, string>): void => send(status, { jsonrpc: '2.0', id: null, error: { code, message } }, headers);

    if (new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') return send(404);
    if (!loopbackHost(req.headers.host, bound)) {
      log(`refused a request for the host "${req.headers.host ?? ''}"`);
      return rpcError(403, -32000, 'Forbidden host.');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !loopbackOrigin(origin)) {
      log(`refused a request from the origin "${origin}"`);
      return rpcError(403, -32000, 'Forbidden origin.');
    }
    const auth = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    if (!auth || !sameToken(auth[1], options.token)) {
      log('refused a request with a missing or wrong token');
      return rpcError(401, -32001, 'Unauthorized.', { 'www-authenticate': 'Bearer realm="dbx"' });
    }
    if (req.method !== 'POST') return rpcError(405, -32000, 'Use POST.', { allow: 'POST' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return rpcError(415, -32000, 'Send application/json.');

    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        tooBig = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {});
    req.on('close', () => {
      if (tooBig && !res.headersSent) rpcError(413, -32000, 'The request is too big.');
    });
    req.on('end', () => {
      void (async () => {
        let message: unknown;
        try {
          message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return rpcError(400, -32700, 'Parse error.');
        }
        try {
          if (Array.isArray(message)) {
            if (message.length === 0) return rpcError(400, -32600, 'An empty batch.');
            const replies = (await Promise.all(message.map((m) => options.handler(m)))).filter((r) => r !== undefined);
            return replies.length === 0 ? send(202) : send(200, replies);
          }
          const reply = await options.handler(message);
          return reply === undefined ? send(202) : send(200, reply);
        } catch (err) {
          log(`the handler failed: ${err instanceof Error ? err.message : String(err)}`);
          return rpcError(500, -32603, 'Internal error.');
        }
      })();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      bound = (server.address() as AddressInfo).port;
      server.off('error', reject);
      server.on('error', (err) => log(`server error: ${err.message}`));
      resolve({
        port: bound,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
