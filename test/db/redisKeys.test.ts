// The key viewer's reading and writing and the console's rules, against the Redis dev container (see redis.test.ts). Works in database 14.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { devEnv } from '../../bench/env.ts';
import { applyOp, commandsOf, freeCopyName, PAGE, readFirst, readHead, readPage, problemWith } from '../../src/redis/keyOps.ts';
import { runLine, runText, type RunPolicy } from '../../src/redis/consoleRun.ts';
import type { ConsoleEntry } from '../../src/redis/protocol.ts';
import { RedisSession } from '../../src/redis/session.ts';

const PORT = 46379;
const DB = 14;

const up = await new Promise<boolean>((resolve) => {
  const s = connect({ host: '127.0.0.1', port: PORT, timeout: 1500 });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
  s.once('timeout', () => (s.destroy(), resolve(false)));
});

if (!up) test('redis key tests', { skip: 'the Redis dev container is not running' }, () => {});
else {
  let password = '';
  try {
    password = devEnv().DBX_REDIS_PASSWORD ?? '';
  } catch {
    /* the connection says so */
  }

  describe('redis keys and console', () => {
    let s: RedisSession;
    before(async () => {
      s = await RedisSession.connect({ host: '127.0.0.1', port: PORT, user: '', password, db: DB, connectTimeoutMs: 5000 });
      await s.call(DB, ['FLUSHDB']);
    });
    after(async () => {
      await s.call(DB, ['FLUSHDB']);
      await s.close();
    });

    const policy = (over: Partial<RunPolicy> = {}): RunPolicy => ({ readOnly: false, confirmWrites: false, confirm: async () => true, ...over });

    test('a string: text, binary, a big one is cut and cannot be saved', async () => {
      await s.call(DB, ['SET', 'k:text', '{"a":1}']);
      let head = await readHead(s, DB, 'k:text');
      let { body } = await readFirst(s, DB, head);
      assert.equal(head.type, 'string');
      assert.equal(body.type === 'string' && body.cell.t, '{"a":1}');
      await s.call(DB, ['SET', 'k:bin', Buffer.from([0, 1, 255])]);
      head = await readHead(s, DB, 'k:bin');
      ({ body } = await readFirst(s, DB, head));
      assert.ok(body.type === 'string' && body.cell.b && body.cell.h === '0001ff');
      await s.call(DB, ['SET', 'k:big', 'x'.repeat(1_100_000)]);
      head = await readHead(s, DB, 'k:big');
      ({ body } = await readFirst(s, DB, head));
      assert.ok(body.type === 'string' && body.truncated && body.size === 1_100_000 && body.cell.t.length === 1_048_576);
    });

    test('a hash of 450 fields is read in pages, none twice', async () => {
      for (let i = 0; i < 450; i += 150) await s.call(DB, ['HSET', 'k:hash', ...Array.from({ length: 150 }, (_, j) => [`f${i + j}`, `v${i + j}`]).flat()]);
      const head = await readHead(s, DB, 'k:hash');
      assert.equal(head.length, 450);
      let { body, position } = await readFirst(s, DB, head);
      const seen = new Set<string>();
      let pages = 0;
      for (;;) {
        assert.equal(body.type, 'hash');
        if (body.type !== 'hash') break;
        for (const r of body.rows) {
          assert.ok(!seen.has(r.field.t), 'repeated ' + r.field.t);
          seen.add(r.field.t);
        }
        pages++;
        if (!body.more) break;
        ({ body, position } = await readPage(s, DB, head, position));
      }
      assert.equal(seen.size, 450);
    });

    test('lists, sets, sorted sets and streams page', async () => {
      await s.call(DB, ['RPUSH', 'k:list', ...Array.from({ length: PAGE + 50 }, (_, i) => `i${i}`)]);
      let head = await readHead(s, DB, 'k:list');
      let r = await readFirst(s, DB, head);
      assert.ok(r.body.type === 'list' && r.body.rows.length === PAGE && r.body.more);
      r = await readPage(s, DB, head, r.position);
      assert.ok(r.body.type === 'list' && r.body.rows.length === 50 && !r.body.more && r.body.rows[0].index === PAGE);

      await s.call(DB, ['SADD', 'k:set', 'a', 'b']);
      head = await readHead(s, DB, 'k:set');
      r = await readFirst(s, DB, head);
      assert.ok(r.body.type === 'set' && r.body.rows.length === 2 && !r.body.more);

      await s.call(DB, ['ZADD', 'k:z', '2', 'b', '1', 'a']);
      head = await readHead(s, DB, 'k:z');
      r = await readFirst(s, DB, head);
      assert.ok(r.body.type === 'zset' && r.body.rows[0].member.t === 'a' && r.body.rows[0].score === '1');

      for (let i = 0; i < 3; i++) await s.call(DB, ['XADD', 'k:x', '*', 'n', String(i)]);
      head = await readHead(s, DB, 'k:x');
      r = await readFirst(s, DB, head);
      assert.ok(r.body.type === 'stream' && r.body.rows.length === 3 && r.body.rows[1].fields[0].value.t === '1');

      head = await readHead(s, DB, 'k:missing');
      r = await readFirst(s, DB, head);
      assert.equal(r.body.type, 'none');
    });

    test('operations change keys of every type', async () => {
      await applyOp(s, DB, 'k:text', { op: 'setString', text: 'new' });
      assert.equal(String(await s.call(DB, ['GET', 'k:text'])), 'new');

      await s.call(DB, ['EXPIRE', 'k:text', '300']);
      await applyOp(s, DB, 'k:text', { op: 'setString', text: 'again' });
      assert.ok((await readHead(s, DB, 'k:text')).ttl > 0, 'editing keeps the expiry');

      await applyOp(s, DB, 'k:hash', { op: 'hset', field: { text: 'added' }, value: 'yes' });
      assert.equal(String(await s.call(DB, ['HGET', 'k:hash', 'added'])), 'yes');
      await applyOp(s, DB, 'k:hash', { op: 'hset', field: { hex: Buffer.from('f1').toString('hex') }, value: 'changed' });
      assert.equal(String(await s.call(DB, ['HGET', 'k:hash', 'f1'])), 'changed');
      await applyOp(s, DB, 'k:hash', { op: 'hdel', hex: Buffer.from('added').toString('hex') });
      assert.equal(await s.call(DB, ['HEXISTS', 'k:hash', 'added']), 0);

      await applyOp(s, DB, 'k:list', { op: 'lset', index: 0, value: 'first' });
      await applyOp(s, DB, 'k:list', { op: 'lpush', value: 'zero' });
      await applyOp(s, DB, 'k:list', { op: 'rpush', value: 'last' });
      assert.equal(String(await s.call(DB, ['LINDEX', 'k:list', '0'])), 'zero');
      assert.equal(String(await s.call(DB, ['LINDEX', 'k:list', '-1'])), 'last');
      const before = Number(await s.call(DB, ['LLEN', 'k:list']));
      await applyOp(s, DB, 'k:list', { op: 'ldel', index: 1 });
      assert.equal(Number(await s.call(DB, ['LLEN', 'k:list'])), before - 1);
      assert.equal(String(await s.call(DB, ['LINDEX', 'k:list', '1'])), 'i1', 'the item after the deleted one moved up');

      await applyOp(s, DB, 'k:set', { op: 'sadd', value: 'c' });
      await applyOp(s, DB, 'k:set', { op: 'srem', hex: Buffer.from('a').toString('hex') });
      assert.deepEqual((await s.setPage(DB, 'k:set', '0', 10)).members.map(String).sort(), ['b', 'c']);

      await applyOp(s, DB, 'k:z', { op: 'zadd', member: { text: 'c' }, score: '1.5' });
      await applyOp(s, DB, 'k:z', { op: 'zadd', member: { text: 'a' }, score: '-inf' });
      await applyOp(s, DB, 'k:z', { op: 'zrem', hex: Buffer.from('b').toString('hex') });
      assert.deepEqual((await s.zsetPage(DB, 'k:z', 0, 10)).map((z) => `${z.member}:${z.score}`), ['a:-inf', 'c:1.5']);

      await applyOp(s, DB, 'k:x', { op: 'xadd', fields: [{ name: 'who', value: 'me' }] });
      assert.equal(Number(await s.call(DB, ['XLEN', 'k:x'])), 4);
      const first = (await s.streamPage(DB, 'k:x', undefined, 1))[0].id;
      await applyOp(s, DB, 'k:x', { op: 'xdel', id: first });
      assert.equal(Number(await s.call(DB, ['XLEN', 'k:x'])), 3);
    });

    test('an operation with a mistake is refused before it is sent, a wrong type by the server', async () => {
      assert.match(problemWith({ op: 'zadd', member: { text: 'm' }, score: 'abc' }) ?? '', /not a number/);
      assert.match(problemWith({ op: 'xadd', fields: [] }) ?? '', /at least one field/);
      assert.match(problemWith({ op: 'lset', index: -1, value: 'x' }) ?? '', /index/);
      await assert.rejects(applyOp(s, DB, 'k:hash', { op: 'rpush', value: 'x' }), /WRONGTYPE/);
      await assert.rejects(applyOp(s, DB, 'k:list', { op: 'lset', index: 99999, value: 'x' }), /index out of range/);
    });

    test('commandsOf says what an operation sends (for the read-only check)', () => {
      assert.equal(String(commandsOf('k', { op: 'ldel', index: 3 })[0][0]), 'LSET');
      assert.equal(commandsOf('k', { op: 'ldel', index: 3 }).length, 2);
    });

    test('a copy gets a free name', async () => {
      await s.call(DB, ['SET', 'doc', '1']);
      assert.equal(await freeCopyName(s, DB, 'doc'), 'doc:copy');
      await s.call(DB, ['SET', 'doc:copy', '1']);
      assert.equal(await freeCopyName(s, DB, 'doc'), 'doc:copy2');
    });

    test('console: replies as redis-cli shows them', async () => {
      const run = (line: string, p = policy()) => runLine(s, DB, line, p);
      assert.equal((await run('SET greeting "hello world"')).text, 'OK');
      assert.equal((await run('GET greeting')).text, '"hello world"');
      assert.equal((await run('GET nothing')).text, '(nil)');
      assert.equal((await run('PING')).text, 'PONG');
      assert.equal((await run('TYPE greeting')).text, 'string');
      assert.equal((await run('EXISTS greeting')).text, '(integer) 1');
      assert.equal((await run('SET greeting x GET')).text, '"hello world"', 'SET … GET answers with the old value, in quotes');
      assert.equal((await run('RPUSH nums 1 2 3')).text, '(integer) 3');
      assert.equal((await run('LRANGE nums 0 -1')).text, '1) "1"\n2) "2"\n3) "3"');
      assert.equal((await run('SET bin "\\x00\\xff"')).ok, true);
      assert.equal((await run('GET bin')).text, '"\\x00\\xff"');
      const wrong = await run('LPUSH greeting x');
      assert.equal(wrong.ok, false);
      assert.match(wrong.text, /^\(error\) WRONGTYPE/);
      assert.equal((await run('SET "unterminated')).ok, false);
    });

    test('console: read only refuses writes, unsupported commands say why', async () => {
      const ro = policy({ readOnly: true });
      assert.equal((await runLine(s, DB, 'GET greeting', ro)).ok, true);
      const set = await runLine(s, DB, 'SET a 1', ro);
      assert.equal(set.ok, false);
      assert.match(set.text, /read only/);
      assert.equal(await s.call(DB, ['EXISTS', 'a']), 0);
      assert.equal((await runLine(s, DB, 'FLUSHDB', ro)).ok, false);
      const sub = await runLine(s, DB, 'SUBSCRIBE news', policy());
      assert.equal(sub.ok, false);
      assert.match(sub.text, /waits or streams/);
      assert.match((await runLine(s, DB, 'SELECT 3', policy())).text, /one database/);
    });

    test('console: dangerous commands and KEYS are asked about', async () => {
      const asked: string[] = [];
      const no = policy({ confirm: async (kind) => (asked.push(kind), false) });
      const refused = await runLine(s, DB, 'FLUSHDB', no);
      assert.equal(refused.ok, false);
      assert.equal(refused.text, 'Cancelled.');
      assert.equal(Number(await s.call(DB, ['DBSIZE'])) > 0, true, 'nothing was flushed');
      await runLine(s, DB, 'KEYS *', no);
      assert.deepEqual(asked, ['dangerous', 'heavy']);
      const yes = policy({ confirm: async (kind) => (asked.push(kind), true) });
      assert.equal((await runLine(s, DB, 'KEYS greet*', yes)).ok, true);
      const ask = policy({ confirmWrites: true, confirm: async (kind) => (asked.push(`w:${kind}`), false) });
      assert.equal((await runLine(s, DB, 'SET q 1', ask)).text, 'Cancelled.');
      assert.equal((await runLine(s, DB, 'GET q', ask)).ok, true, 'reads are not asked about');
      assert.ok(asked.includes('w:write'));
    });

    test('console: a script runs line by line and stops at the first mistake', async () => {
      const entries: ConsoleEntry[] = [];
      await runText(s, DB, '# a comment\nSET s1 1\nSET s2 2\nLPUSH s1 x\nSET s3 3', policy(), (e) => entries.push(e));
      assert.deepEqual(entries.map((e) => e.ok), [true, true, false]);
      assert.equal(await s.call(DB, ['EXISTS', 's3']), 0);
    });
  });
}
