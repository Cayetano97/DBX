import { tr } from '../shared/translate.ts';
// What a command does, by its name (and its first word after it where that decides: CONFIG GET reads, CONFIG SET changes the server). Used by a
// read-only connection (only reads go through), by the console (what is dangerous asks first, what cannot be run in a console is refused) and by
// the key viewer. A command that is not known counts as a write: a refusal costs a retry, a missed write costs a key. Pure.

export type CommandKind = 'read' | 'write' | 'dangerous' | 'unsupported';

const READ = new Set(
  [
    'get', 'mget', 'getrange', 'strlen', 'exists', 'type', 'ttl', 'pttl', 'expiretime', 'pexpiretime', 'dump', 'randomkey', 'scan', 'keys', 'dbsize', 'ping', 'echo', 'time', 'lolwut',
    'hget', 'hgetall', 'hkeys', 'hvals', 'hlen', 'hmget', 'hexists', 'hscan', 'hstrlen', 'hrandfield',
    'lrange', 'llen', 'lindex', 'lpos',
    'smembers', 'scard', 'sismember', 'smismember', 'sscan', 'srandmember', 'sinter', 'sunion', 'sdiff', 'sintercard',
    'zrange', 'zrevrange', 'zrangebyscore', 'zrevrangebyscore', 'zrangebylex', 'zrevrangebylex', 'zscore', 'zmscore', 'zcard', 'zrank', 'zrevrank', 'zcount', 'zlexcount', 'zscan', 'zrandmember', 'zinter', 'zunion', 'zdiff',
    'xrange', 'xrevrange', 'xlen', 'xinfo', 'xpending',
    'bitcount', 'bitpos', 'getbit', 'pfcount',
    'geopos', 'geodist', 'geohash', 'geosearch', 'georadius_ro', 'georadiusbymember_ro',
    'json.get', 'json.mget', 'json.type', 'json.strlen', 'json.arrlen', 'json.objlen', 'json.objkeys', 'json.resp',
    'ts.get', 'ts.range', 'ts.mrange', 'ts.info',
    'eval_ro', 'evalsha_ro', 'fcall_ro', 'command', 'info', 'lastsave', 'role', 'memory', 'object', 'substr', 'sort_ro',
  ],
);

/** A read when the first word after the command is one of these (the others of the command change something). */
const READ_SUB: Record<string, Set<string>> = {
  config: new Set(['get']),
  client: new Set(['list', 'info', 'getname', 'id', 'trackinginfo', 'getredir']),
  memory: new Set(['usage', 'stats', 'doctor', 'malloc-stats']),
  object: new Set(['encoding', 'freq', 'idletime', 'refcount', 'help']),
  slowlog: new Set(['get', 'len']),
  latency: new Set(['latest', 'history', 'doctor', 'graph', 'histogram']),
  acl: new Set(['list', 'users', 'whoami', 'cat', 'getuser']),
  script: new Set(['exists']),
  function: new Set(['list', 'stats', 'dump']),
  cluster: new Set(['info', 'nodes', 'slots', 'shards', 'keyslot', 'countkeysinslot', 'getkeysinslot', 'myid', 'links', 'replicas', 'slaves']),
  pubsub: new Set(['channels', 'numsub', 'numpat', 'shardchannels', 'shardnumsub']),
  xinfo: new Set(['stream', 'groups', 'consumers']),
  command: new Set(['info', 'count', 'docs', 'getkeys', 'list']),
  module: new Set(['list']),
};

const DANGEROUS = new Set([
  'flushall', 'flushdb', 'shutdown', 'debug', 'replicaof', 'slaveof', 'failover', 'swapdb', 'migrate', 'save', 'bgsave', 'bgrewriteaof', 'restore',
]);
/** Reads that cost the whole server a pause when the database is big: asked about once, not refused on a read-only connection. */
const HEAVY = new Set(['keys']);
/** Dangerous by their word after the command. */
const DANGEROUS_SUB: Record<string, Set<string>> = {
  config: new Set(['set', 'rewrite', 'resetstat']),
  client: new Set(['kill', 'pause', 'unpause', 'reply', 'no-evict']),
  acl: new Set(['setuser', 'deluser', 'save', 'load']),
  script: new Set(['flush', 'kill']),
  function: new Set(['flush', 'delete', 'restore', 'kill']),
  cluster: new Set(['reset', 'failover', 'flushslots', 'forget', 'meet', 'replicate', 'saveconfig', 'setslot', 'addslots', 'delslots', 'bumpepoch', 'set-config-epoch']),
  module: new Set(['load', 'unload', 'loadex']),
  memory: new Set(['purge']),
  slowlog: new Set(['reset']),
  latency: new Set(['reset']),
};

/** Commands that wait for something to happen on the server, or that stream: a console runs one command and shows its reply. */
const UNSUPPORTED = new Set(['subscribe', 'psubscribe', 'ssubscribe', 'unsubscribe', 'punsubscribe', 'sunsubscribe', 'monitor', 'sync', 'psync', 'blpop', 'brpop', 'brpoplpush', 'blmove', 'blmpop', 'bzpopmin', 'bzpopmax', 'bzmpop', 'multi', 'exec', 'discard', 'watch', 'unwatch', 'quit', 'reset', 'select', 'auth', 'hello']);

export interface Classified {
  kind: CommandKind;
  /** A read that scans the whole database (KEYS). */
  heavy?: boolean;
  /** The command, in lower case, with its word after it when that decides. */
  name: string;
  /** Why it is refused, for `unsupported`. */
  reason?: string;
}

export function classify(args: readonly (string | Buffer)[]): Classified {
  const word = (i: number): string => (args[i] === undefined ? '' : Buffer.isBuffer(args[i]) ? (args[i] as Buffer).toString('utf8') : (args[i] as string)).toLowerCase();
  const cmd = word(0);
  const sub = word(1);
  const name = sub !== '' && (DANGEROUS_SUB[cmd] || READ_SUB[cmd]) ? `${cmd} ${sub}` : cmd;
  if (cmd === '') return { kind: 'read', name: '' };
  if (UNSUPPORTED.has(cmd)) {
    const why: Record<string, string> = {
      select: 'The console is bound to one database: choose another in the tree.',
      auth: 'The connection is already signed in: change the password in the connection.',
      multi: 'A transaction needs the same connection for several commands: run each command on its own (or use a script with EVAL).',
      exec: 'A transaction needs the same connection for several commands.',
      discard: 'A transaction needs the same connection for several commands.',
      watch: 'WATCH needs the same connection for several commands.',
      unwatch: 'WATCH needs the same connection for several commands.',
      quit: 'To close the connection, disconnect it in the tree.',
      reset: 'To reset the connection, disconnect it in the tree.',
      hello: 'The protocol is chosen by DBX.',
    };
    return { kind: 'unsupported', name: cmd, reason: why[cmd] !== undefined ? tr(why[cmd]) : tr('{0} waits or streams: a console runs one command and shows its reply.', cmd.toUpperCase()) };
  }
  if (DANGEROUS_SUB[cmd]?.has(sub)) return { kind: 'dangerous', name };
  if (DANGEROUS.has(cmd)) return { kind: 'dangerous', name };
  if (READ_SUB[cmd]) return { kind: READ_SUB[cmd].has(sub) ? 'read' : 'write', name };
  if (cmd === 'memory' || cmd === 'object') return { kind: READ.has(cmd) ? 'read' : 'write', name };
  if (cmd === 'sort') return { kind: args.some((_, i) => word(i) === 'store') ? 'write' : 'read', name: cmd };
  if (cmd === 'eval' || cmd === 'evalsha' || cmd === 'fcall') return { kind: 'write', name: cmd };
  if (HEAVY.has(cmd)) return { kind: 'read', name: cmd, heavy: true };
  return { kind: READ.has(cmd) ? 'read' : 'write', name: cmd };
}

/** Why a command may not run on a connection that is read only, or undefined when it may. */
export function readOnlyProblem(args: readonly (string | Buffer)[]): string | undefined {
  const c = classify(args);
  if (c.kind === 'read' || c.kind === 'unsupported') return undefined;
  return tr('{0} can change data or the server, and this connection is read only.', c.name.toUpperCase());
}
