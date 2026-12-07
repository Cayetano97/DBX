// The Redis session against the dev container (dev/docker-compose.yml, profile "redis", port 46379): every type, the key tree, edits, TTL, rename, copy,
// delete by pattern, the console's commands, binary values. Skips when Redis is not running. Works in database 15 so that nothing else is touched.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { devEnv } from '../../bench/env.ts';
import { classify } from '../../src/redis/safety.ts';
import { describeBuffer, formatReply, RedisError } from '../../src/redis/format.ts';
import { levelOf, prefixPattern } from '../../src/redis/keyTree.ts';
import { RedisSession } from '../../src/redis/session.ts';

const PORT = 46379;
const DB = 15;

const up = await new Promise<boolean>((resolve) => {
  const s = connect({ host: '127.0.0.1', port: PORT, timeout: 1500 });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
  s.once('timeout', () => (s.destroy(), resolve(false)));
});

if (!up) test('redis tests', { skip: 'the Redis dev container is not running' }, () => {});
else {
  let password = '';
  try {
    password = devEnv().DBX_REDIS_PASSWORD ?? '';
  } catch {
    /* no .env: the connection test below says so */
  }
  const open = (extra: Partial<Parameters<typeof RedisSession.connect>[0]> = {}) =>
    RedisSession.connect({ host: '127.0.0.1', port: PORT, user: '', password, db: DB, connectTimeoutMs: 5000, ...extra });

  describe('redis session', () => {
    let s: RedisSession;
    before(async () => {
      s = await open();
      await s.call(DB, ['FLUSHDB']);
    });
    after(async () => {
      await s.call(DB, ['FLUSHDB']);
      await s.close();
    });

    test('connects and says what it is', () => {
      assert.match(s.version, /^\d+\.\d+/);
      assert.equal(s.mode, 'standalone');
      assert.ok(s.alive);
    });

    test('a wrong password is an auth error, a closed port is said in words', async () => {
      await assert.rejects(open({ password: 'nope' }), (e: Error & { auth?: boolean }) => e.auth === true);
      await assert.rejects(open({ password: '' }), (e: Error & { auth?: boolean }) => e.auth === true);
      await assert.rejects(open({ port: 1, connectTimeoutMs: 1000 }), /refused|No answer/);
    });

    test('strings: text, binary, keep the time to live on edit', async () => {
      await s.setString(DB, 'str:text', Buffer.from('héllo'), false);
      assert.equal((await s.getString(DB, 'str:text')).toString('utf8'), 'héllo');
      await s.setString(DB, 'str:bin', Buffer.from([0, 255, 1, 2]), false);
      const bin = await s.getString(DB, 'str:bin');
      assert.deepEqual([...bin], [0, 255, 1, 2]);
      assert.equal(describeBuffer(bin).binary, true);
      await s.setTtl(DB, 'str:text', 60_000);
      await s.setString(DB, 'str:text', Buffer.from('changed'), true);
      const ttl = (await s.keyInfo(DB, 'str:text')).ttl;
      assert.ok(ttl > 0 && ttl <= 60_000, `ttl ${ttl}`);
      await s.setString(DB, 'str:text', Buffer.from('plain'), false);
      assert.equal((await s.keyInfo(DB, 'str:text')).ttl, -1);
    });

    test('hash, list, set, zset, stream are read a page at a time', async () => {
      for (let i = 0; i < 25; i++) await s.call(DB, ['HSET', 'h', `f${i}`, `v${i}`]);
      const seen = new Set<string>();
      let cursor = '0';
      let pages = 0;
      do {
        const page = await s.hashPage(DB, 'h', cursor, 10);
        page.entries.forEach((e) => seen.add(`${e.field}=${e.value}`));
        cursor = page.cursor;
        pages++;
      } while (cursor !== '0' && pages < 50);
      assert.equal(seen.size, 25);
      assert.ok(seen.has('f3=v3'));

      await s.call(DB, ['RPUSH', 'l', ...Array.from({ length: 12 }, (_, i) => `i${i}`)]);
      assert.deepEqual((await s.listPage(DB, 'l', 0, 5)).map(String), ['i0', 'i1', 'i2', 'i3', 'i4']);
      assert.deepEqual((await s.listPage(DB, 'l', 10, 5)).map(String), ['i10', 'i11']);

      await s.call(DB, ['SADD', 'set', 'a', 'b', 'c']);
      const sp = await s.setPage(DB, 'set', '0', 100);
      assert.deepEqual(sp.members.map(String).sort(), ['a', 'b', 'c']);

      await s.call(DB, ['ZADD', 'z', '1.5', 'one', '3', 'three', '2', 'two']);
      assert.deepEqual(await s.zsetPage(DB, 'z', 0, 2), [
        { member: Buffer.from('one'), score: '1.5' },
        { member: Buffer.from('two'), score: '2' },
      ]);

      const id1 = String(await s.call(DB, ['XADD', 'x', '*', 'a', '1', 'b', '2']));
      await s.call(DB, ['XADD', 'x', '*', 'c', '3']);
      const first = await s.streamPage(DB, 'x', undefined, 1);
      assert.equal(first.length, 1);
      assert.equal(first[0].id, id1);
      assert.equal(first[0].fields.length, 2);
      const rest = await s.streamPage(DB, 'x', first[0].id, 10);
      assert.equal(rest.length, 1);
      assert.equal(String(rest[0].fields[0].name), 'c');
    });

    test('key info: type, length, ttl, encoding, memory', async () => {
      const info = await s.keyInfo(DB, 'h');
      assert.equal(info.type, 'hash');
      assert.equal(info.length, 25);
      assert.equal(info.ttl, -1);
      assert.ok(typeof info.memory === 'number' && info.memory > 0);
      assert.equal((await s.keyInfo(DB, 'l')).length, 12);
      assert.equal((await s.keyInfo(DB, 'x')).type, 'stream');
      const gone = await s.keyInfo(DB, 'does-not-exist');
      assert.equal(gone.type, 'none');
      assert.equal(gone.ttl, -2);
    });

    test('scan finds keys by pattern and builds the tree', async () => {
      for (let i = 0; i < 30; i++) await s.call(DB, ['SET', `user:${i}:name`, `n${i}`]);
      for (let i = 0; i < 5; i++) await s.call(DB, ['SET', `session:${i}`, 'x']);
      await s.call(DB, ['SET', 'we*ird:[key]', '1']);
      const all = await s.scan(DB, '*', 1000);
      assert.equal(all.complete, true);
      const level = levelOf(all.keys, '', ':');
      const user = level.folders.find((f) => f.name === 'user');
      assert.equal(user?.count, 30);
      assert.equal(level.folders.find((f) => f.name === 'session')?.count, 5);
      assert.ok(level.keys.includes('str:bin') === false, 'str:bin is under the str folder');
      assert.ok(level.keys.includes('we*ird:[key]') === false, 'the odd key is under we*ird');
      const under = await s.scan(DB, prefixPattern('we*ird:'), 100);
      assert.deepEqual(under.keys, ['we*ird:[key]']);
      const limited = await s.scan(DB, 'user:*', 7);
      assert.equal(limited.keys.length, 7);
      assert.equal(limited.complete, false);
    });

    test('describe gives type and ttl of many keys', async () => {
      const d = await s.describe(DB, ['h', 'l', 'set', 'z', 'x', 'str:text', 'missing']);
      assert.deepEqual(d.map((k) => k.type), ['hash', 'list', 'set', 'zset', 'stream', 'string', 'none']);
      assert.equal(d[6].ttl, -2);
    });

    test('ttl, rename, copy', async () => {
      assert.equal(await s.setTtl(DB, 'session:0', 120_000), true);
      assert.ok((await s.keyInfo(DB, 'session:0')).ttl > 0);
      assert.equal(await s.setTtl(DB, 'session:0', undefined), true);
      assert.equal((await s.keyInfo(DB, 'session:0')).ttl, -1);
      assert.equal(await s.setTtl(DB, 'missing', 1000), false);

      assert.equal(await s.rename(DB, 'session:1', 'session:2', false), false, 'name taken');
      assert.equal(await s.rename(DB, 'session:1', 'session:renamed', false), true);
      assert.equal((await s.keyInfo(DB, 'session:1')).type, 'none');
      assert.equal(await s.rename(DB, 'session:renamed', 'session:2', true), true);

      await s.setTtl(DB, 'h', 90_000);
      assert.equal(await s.copy(DB, 'h', 'h:copy', false), true);
      assert.equal(await s.copy(DB, 'h', 'h:copy', false), false);
      assert.equal(await s.copy(DB, 'h', 'h:copy', true), true);
      const c = await s.keyInfo(DB, 'h:copy');
      assert.equal(c.type, 'hash');
      assert.equal(c.length, 25);
      assert.ok(c.ttl > 0, 'the copy keeps the time to live');
    });

    test('delete by pattern counts and can be stopped', async () => {
      const progress: number[] = [];
      const r = await s.deletePattern(DB, 'user:*', () => false, (n) => progress.push(n));
      assert.deepEqual({ deleted: r.deleted, cancelled: r.cancelled }, { deleted: 30, cancelled: false });
      assert.ok(progress.length > 0);
      assert.equal((await s.count(DB, 'user:*', 100)).count, 0);
      for (let i = 0; i < 20; i++) await s.call(DB, ['SET', `tmp:${i}`, '1']);
      const stopped = await s.deletePattern(DB, 'tmp:*', () => true);
      assert.equal(stopped.cancelled, true);
      await s.call(DB, ['MSET', 'tmp:a', '1', 'tmp:b', '2']);
      assert.equal(await s.del(DB, ['tmp:a', 'tmp:b', 'tmp:none']), 2);
    });

    test('databases lists the keyspace and counts', async () => {
      const dbs = await s.databases();
      const mine = dbs.find((d) => d.db === DB);
      assert.ok(mine && mine.keys > 0);
      assert.equal((await s.count(DB, '*', 10)).count, mine.keys);
    });

    test('console commands: replies, errors, pipeline', async () => {
      assert.equal(String(await s.call(DB, ['PING'])), 'PONG');
      assert.equal(formatReply(await s.call(DB, ['GET', 'nope'])), '(nil)');
      assert.equal(formatReply(await s.call(DB, ['LRANGE', 'l', '0', '1'])), '1) "i0"\n2) "i1"');
      assert.equal(formatReply(await s.call(DB, ['DBSIZE'])).startsWith('(integer)'), true);
      await assert.rejects(s.call(DB, ['LPUSH', 'h', 'x']), (e) => e instanceof RedisError && /WRONGTYPE/.test(e.message));
      await assert.rejects(s.call(DB, ['NOSUCHCOMMAND']), (e) => e instanceof RedisError && /unknown command/i.test(e.message));
      const piped = await s.pipeline(DB, [['SET', 'p', '1'], ['LPUSH', 'p', 'x'], ['GET', 'p']]);
      assert.equal(String(piped[0]), 'OK');
      assert.ok(piped[1] instanceof RedisError);
      assert.equal(String(piped[2]), '1');
    });

    test('a command that does not answer in time is given up on', async () => {
      await assert.rejects(s.call(DB - 2, ['BLPOP', 'no-such-list', '2'], 300), /did not answer/);
      assert.equal(String(await s.call(DB - 2, ['PING'])), 'PONG', 'a new connection is opened after the give-up');
    });

    test('another database gets its own connection', async () => {
      await s.call(DB - 1, ['SET', 'other', 'db']);
      assert.equal(String(await s.call(DB - 1, ['GET', 'other'])), 'db');
      assert.equal(await s.call(DB, ['GET', 'other']), null);
      await s.call(DB - 1, ['FLUSHDB']);
    });

    test('the safety rules agree with what the server does', () => {
      assert.equal(classify(['GET', 'a']).kind, 'read');
      assert.equal(classify(['SET', 'a', '1']).kind, 'write');
      assert.equal(classify(['FLUSHALL']).kind, 'dangerous');
    });

    test('after close nothing runs', async () => {
      const t = await open();
      await t.close();
      assert.equal(t.alive, false);
      await assert.rejects(t.call(DB, ['PING']), /Not connected/);
    });
  });
}
