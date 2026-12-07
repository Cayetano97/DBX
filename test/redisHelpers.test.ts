import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readScript, splitCommand } from '../src/redis/commandLine.ts';
import { RedisError, describeBuffer, formatBytes, formatReply, formatTtl, hexDump, parseTtl, quote, replyToData } from '../src/redis/format.ts';
import { levelOf, prefixPattern, shortName } from '../src/redis/keyTree.ts';
import { DEFAULT_KEY_DELIMITER, describeRedis, isRedisEntry, parseRedisProfile, parseRedisUrl, redisToStored, sameRedisTarget } from '../src/redis/profile.ts';
import { classify, readOnlyProblem } from '../src/redis/safety.ts';

const args = (line: string): string[] => {
  const r = splitCommand(line);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.args.map((b) => b.toString('utf8'));
};

// ---- the console's command line ----

test('words, double quotes, single quotes and their escapes, as redis-cli reads them', () => {
  assert.deepEqual(args('SET key value'), ['SET', 'key', 'value']);
  assert.deepEqual(args('  GET   "my key"  '), ['GET', 'my key']);
  assert.deepEqual(args('SET k "line\\nbreak\\ttab \\"q\\" \\\\"'), ['SET', 'k', 'line\nbreak\ttab "q" \\']);
  assert.deepEqual(args("SET k 'it\\'s \\n literal'"), ['SET', 'k', "it's \\n literal"], 'single quotes: only \\\' is an escape');
  assert.deepEqual(args('ECHO ""'), ['ECHO', '']);
  assert.deepEqual(args('SET k ñandú'), ['SET', 'k', 'ñandú']);
  assert.deepEqual(args('a"b c'), ['a"b', 'c'], 'a quote inside a bare word is part of it');
});

test('\\xHH is a byte, so a binary value can be written', () => {
  const r = splitCommand('SET k "\\x00\\xff\\x41"');
  assert.ok(r.ok);
  assert.equal(r.args[2].toString('hex'), '00ff41');
});

test('unbalanced quotes and a quote followed by text are errors that say so', () => {
  for (const bad of ['SET k "open', "SET k 'open", 'SET k "a"b']) {
    const r = splitCommand(bad);
    assert.equal(r.ok, false, bad);
  }
  assert.deepEqual(splitCommand('   '), { ok: true, args: [] });
});

test('a script is one command a line; blank lines and comments are left out, with their line numbers kept', () => {
  assert.deepEqual(readScript('# first\nSET a 1\n\n  // note\nGET a\n'), [{ line: 2, text: 'SET a 1' }, { line: 5, text: 'GET a' }]);
});

// ---- what a command does ----

const kind = (line: string): string => classify(args(line)).kind;

test('reads, writes and what is dangerous, by the command and by the word after it', () => {
  for (const c of ['GET a', 'HGETALL h', 'LRANGE l 0 -1', 'ZRANGE z 0 -1 WITHSCORES', 'SCAN 0', 'TTL a', 'INFO', 'CONFIG GET maxmemory', 'MEMORY USAGE a', 'OBJECT ENCODING a', 'CLIENT LIST', 'SLOWLOG GET 5', 'XRANGE s - +', 'KEYS *']) assert.equal(kind(c), 'read', c);
  for (const c of ['SET a 1', 'DEL a', 'HSET h f v', 'LPUSH l x', 'EXPIRE a 10', 'RENAME a b', 'XADD s * f v', 'EVAL "return 1" 0', 'UNKNOWNCMD x', 'SORT l STORE out', 'CLIENT SETNAME x']) assert.equal(kind(c), 'write', c);
  for (const c of ['FLUSHALL', 'FLUSHDB', 'SHUTDOWN', 'CONFIG SET maxmemory 1', 'CLIENT KILL 1.2.3.4:5', 'ACL SETUSER x', 'SCRIPT FLUSH', 'DEBUG SLEEP 1', 'REPLICAOF NO ONE', 'CLUSTER RESET']) assert.equal(kind(c), 'dangerous', c);
  assert.equal(kind('SORT l'), 'read');
});

test('commands that wait or stream, or hold the connection, are refused in a console with the reason', () => {
  for (const c of ['SUBSCRIBE ch', 'MONITOR', 'BLPOP l 0', 'MULTI', 'SELECT 3', 'AUTH x', 'QUIT']) {
    const r = classify(args(c));
    assert.equal(r.kind, 'unsupported', c);
    assert.ok(r.reason && r.reason.length > 10, c);
  }
});

test('KEYS is a read that is heavy; a read-only connection refuses everything but reads, KEYS included', () => {
  assert.equal(classify(args('KEYS *')).heavy, true);
  assert.equal(classify(args('GET a')).heavy, undefined);
  assert.equal(readOnlyProblem(args('GET a')), undefined);
  assert.equal(readOnlyProblem(args('KEYS *')), undefined);
  assert.match(readOnlyProblem(args('SET a 1'))!, /SET can change data/);
  assert.match(readOnlyProblem(args('FLUSHALL'))!, /FLUSHALL/);
  assert.match(readOnlyProblem(args('CONFIG SET x 1'))!, /CONFIG SET/);
  assert.equal(readOnlyProblem(args('CONFIG GET x')), undefined);
});

// ---- replies ----

test('replies print as redis-cli prints them', () => {
  assert.equal(formatReply(5), '(integer) 5');
  assert.equal(formatReply(null), '(nil)');
  assert.equal(formatReply('OK'), 'OK');
  assert.equal(formatReply(Buffer.from('hello "x"\n')), '"hello \\"x\\"\\n"');
  assert.equal(formatReply([]), '(empty array)');
  assert.equal(formatReply([Buffer.from('a'), 2, null]), '1) "a"\n2) (integer) 2\n3) (nil)');
  assert.equal(formatReply(new RedisError('ERR unknown command')), '(error) ERR unknown command');
});

test('nested arrays are lined up under their number', () => {
  const text = formatReply([[Buffer.from('a'), Buffer.from('b')], Buffer.from('c')]);
  assert.equal(text, '1) 1) "a"\n   2) "b"\n2) "c"');
  const long = formatReply(Array.from({ length: 10 }, (_, i) => i));
  assert.match(long, /^ 1\) \(integer\) 0\n 2\)/);
  assert.match(long, /\n10\) \(integer\) 9$/);
});

test('a value is text when it is valid UTF-8 and bytes when it is not', () => {
  assert.deepEqual(describeBuffer(Buffer.from('señal')), { text: 'señal', binary: false });
  assert.deepEqual(describeBuffer(Buffer.from('line\nbreak\ttab')), { text: 'line\nbreak\ttab', binary: false });
  assert.deepEqual(describeBuffer(Buffer.from([0xff, 0xfe, 0x41])), { text: '\\xff\\xfe\\x41', binary: true });
  assert.equal(describeBuffer(Buffer.from([0x61, 0x00, 0x62])).binary, true, 'a NUL makes it binary');
  assert.equal(quote('a\u0001b'), '"a\\x01b"');
  assert.equal(hexDump(Buffer.from('Hello, Redis!!!!!x')).split('\n').length, 2);
  assert.match(hexDump(Buffer.from('Hi')), /^00000000  48 69 +Hi$/);
});

test('a reply as data: text, hex for binary, errors and nesting kept', () => {
  assert.deepEqual(replyToData([Buffer.from('a'), 1, null, Buffer.from([0xff]), [Buffer.from('n')]]), ['a', 1, null, { $hex: 'ff' }, ['n']]);
  assert.deepEqual(replyToData(new RedisError('x')), { error: 'x' });
});

// ---- time ----

test('times to live in words, and what people type for one', () => {
  assert.deepEqual([-2, -1, 500, 45_000, 125_000, 7_500_000, 273_600_000].map(formatTtl), ['no such key', 'no expiry', '500 ms', '45 s', '2 min 5 s', '2 h 5 min', '3 d 4 h']);
  assert.deepEqual(['90', '90s', '5m', '2h', '3d', '1.5h', '250ms', ' 10 min '].map(parseTtl), [90_000, 90_000, 300_000, 7_200_000, 259_200_000, 5_400_000, 250, 600_000]);
  for (const bad of ['', 'abc', '-5', '0', '5x']) assert.equal(parseTtl(bad), undefined, bad);
  assert.deepEqual([900, 2048, 5_242_880].map(formatBytes), ['900 B', '2.0 KB', '5.0 MB']);
});

// ---- the key tree ----

const KEYS = ['user:1:name', 'user:1:email', 'user:2:name', 'user:10:name', 'user:count', 'session:abc', 'session:def', 'config', 'user:', 'cache:a:b:c'];

test('a level is its folders (counted) and its own keys, in natural order', () => {
  const top = levelOf(KEYS, '', ':');
  assert.deepEqual(top.folders.map((f) => [f.name, f.prefix, f.count]), [['cache', 'cache:', 1], ['session', 'session:', 2], ['user', 'user:', 5]]);
  assert.deepEqual(top.keys, ['config', 'user:'], 'a key that is a folder name and a colon is a key, not an empty folder');
  const user = levelOf(KEYS.filter((k) => k.startsWith('user:')), 'user:', ':');
  assert.deepEqual(user.folders.map((f) => [f.name, f.count]), [['1', 2], ['2', 1], ['10', 1]], '1, 2, 10: not 1, 10, 2');
  assert.deepEqual(user.keys, ['user:count']);
});

test('deeper levels, other delimiters and no delimiter', () => {
  const inner = levelOf(['user:1:name', 'user:1:email'], 'user:1:', ':');
  assert.deepEqual([inner.folders.length, inner.keys], [0, ['user:1:email', 'user:1:name']]);
  const slash = levelOf(['a/b/c', 'a/d', 'e'], '', '/');
  assert.deepEqual(slash.folders.map((f) => f.name), ['a']);
  assert.deepEqual(levelOf(['a:b', 'c'], '', '').keys, ['a:b', 'c'], 'with no delimiter every key is a key');
  assert.deepEqual(levelOf(['x::y'], '', '::').folders.map((f) => f.prefix), ['x::']);
  assert.deepEqual(levelOf(['other'], 'user:', ':'), { folders: [], keys: [] }, 'keys outside the prefix are ignored');
});

test('the pattern that finds a prefix escapes what Redis would read as a pattern', () => {
  assert.equal(prefixPattern('user:'), 'user:*');
  assert.equal(prefixPattern('a*b?[c]\\'), 'a\\*b\\?\\[c\\]\\\\*');
  assert.equal(shortName('user:1:name', 'user:1:'), 'name');
  assert.equal(shortName('user:', 'user:'), 'user:');
});

// ---- profiles ----

const entry = { name: 'Cache', engine: 'redis', host: 'localhost' };

test('a Redis entry: defaults, a database as a number or as text, and what is refused', () => {
  const r = parseRedisProfile(entry);
  assert.ok(r.ok);
  assert.deepEqual({ ...r.profile }, { id: 'Cache', name: 'Cache', engine: 'redis', host: 'localhost', port: 6379, database: 0, user: '', ssl: 'disable' });
  assert.equal(isRedisEntry(entry), true);
  assert.equal(isRedisEntry({ engine: 'pg' }), false);
  const db = parseRedisProfile({ ...entry, database: '3' });
  assert.ok(db.ok && db.profile.database === 3);
  for (const bad of [{ ...entry, host: undefined }, { ...entry, port: 0 }, { ...entry, database: -1 }, { ...entry, database: 'x' }, { ...entry, ssl: 'maybe' }, { ...entry, keyDelimiter: '' }, { ...entry, scanLimit: 5 }, { ...entry, color: 'pink' }, { ...entry, ssh: { host: 'b' } }]) {
    assert.equal(parseRedisProfile(bad).ok, false, JSON.stringify(bad));
  }
});

test('an entry is written back as it was, and only what differs from the defaults', () => {
  const raw = { id: 'c', name: 'Cache', engine: 'redis', host: 'h', port: 6380, database: 2, user: 'app', ssl: 'verify', sslCa: '/ca.pem', ssh: { host: 'b', port: 22, user: 'u' }, readOnly: true, confirmWrites: true, environment: 'prod', color: 'red', keyDelimiter: '/', scanLimit: 500 };
  const r = parseRedisProfile(raw);
  assert.ok(r.ok);
  assert.deepEqual(redisToStored(r.profile), raw);
  const plain = parseRedisProfile({ ...entry, keyDelimiter: DEFAULT_KEY_DELIMITER });
  assert.ok(plain.ok);
  assert.equal('keyDelimiter' in redisToStored(plain.profile), false);
});

test('how a connection is shown does not make it another server', () => {
  const a = parseRedisProfile(entry);
  assert.ok(a.ok);
  const b = { ...a.profile, name: 'other', readOnly: true, color: 'red' as const, keyDelimiter: '/', environment: 'x' };
  assert.equal(sameRedisTarget(a.profile, b), true);
  assert.equal(sameRedisTarget(a.profile, { ...a.profile, database: 1 }), false);
  assert.equal(sameRedisTarget(a.profile, { ...a.profile, user: 'x' }), false);
  assert.equal(describeRedis({ ...a.profile, database: 4, user: 'app' }), 'localhost:6379/4 as app');
});

test('a redis:// URL: user, password, host, port and database; rediss:// means TLS', () => {
  const r = parseRedisUrl('rediss://app:p%40ss@cache.example.com:6380/5');
  assert.ok(r.ok);
  assert.deepEqual([r.profile.host, r.profile.port, r.profile.database, r.profile.user, r.profile.ssl, r.password], ['cache.example.com', 6380, 5, 'app', 'verify', 'p@ss']);
  const old = parseRedisUrl('redis://:secret@localhost');
  assert.ok(old.ok);
  assert.deepEqual([old.profile.user, old.password, old.profile.port, old.profile.database, old.profile.ssl], ['', 'secret', 6379, 0, 'disable']);
  for (const bad of ['', 'localhost:6379', 'http://x', 'redis://', 'redis://h/abc', 'redis://h:99999']) assert.equal(parseRedisUrl(bad).ok, false, bad);
});
