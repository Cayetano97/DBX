// Reading a key of any type a page at a time and changing it, as the key viewer asks. Nothing here knows about VS Code: it takes a session and gives plain
// data (src/redis/protocol.ts), so it is tested against a real server. A page of a hash, set or zset is read with a cursor that is kept by the caller.
import { describeBuffer } from './format.ts';
import type { Cell, KeyBody, KeyHead, KeyOp } from './protocol.ts';
import type { RedisSession } from './session.ts';

/** Rows read per page. */
export const PAGE = 200;
/** A string longer than this is read in part and cannot be saved from the viewer (it would cut the value). */
export const MAX_STRING = 1_048_576;

export const cell = (value: Buffer): Cell => {
  const d = describeBuffer(value);
  return { t: d.text, b: d.binary, h: value.toString('hex') };
};

/** Where the next page of a key starts: a SCAN cursor, an offset, or the last stream id. */
export interface Position {
  cursor: string;
  offset: number;
  lastId?: string;
  /** Members of a set or hash seen already (SCAN may repeat one). */
  seen: Set<string>;
}

export const startPosition = (): Position => ({ cursor: '0', offset: 0, seen: new Set() });

export async function readHead(session: RedisSession, db: number, key: string): Promise<KeyHead> {
  const { type, ttl, encoding, memory, length } = await session.keyInfo(db, key);
  return { key, type, ttl, ...(encoding ? { encoding } : {}), ...(memory === undefined ? {} : { memory }), ...(length === undefined ? {} : { length }) };
}

/** The first page of a key (and where the second starts). */
export function readFirst(session: RedisSession, db: number, head: KeyHead): Promise<{ body: KeyBody; position: Position }> {
  return readPage(session, db, head, startPosition());
}

export async function readPage(session: RedisSession, db: number, head: KeyHead, from: Position): Promise<{ body: KeyBody; position: Position }> {
  const position: Position = { cursor: from.cursor, offset: from.offset, ...(from.lastId === undefined ? {} : { lastId: from.lastId }), seen: from.seen };
  const key = head.key;
  switch (head.type) {
    case 'none':
      return { body: { type: 'none' }, position };
    case 'string': {
      const size = head.length ?? 0;
      const value = size > MAX_STRING ? ((await session.call(db, ['GETRANGE', key, '0', String(MAX_STRING - 1)])) as Buffer) : await session.getString(db, key);
      return { body: { type: 'string', cell: cell(value), size, truncated: size > MAX_STRING }, position };
    }
    case 'hash': {
      const rows: { field: Cell; value: Cell }[] = [];
      // a page is whatever SCAN gives: it may be fewer rows than asked, so it is read until there are enough or the key ends
      do {
        const page = await session.hashPage(db, key, position.cursor, PAGE);
        position.cursor = page.cursor;
        for (const e of page.entries) {
          const id = e.field.toString('hex');
          if (position.seen.has(id)) continue;
          position.seen.add(id);
          rows.push({ field: cell(e.field), value: cell(e.value) });
        }
      } while (position.cursor !== '0' && rows.length < PAGE);
      rows.sort((a, b) => (a.field.t < b.field.t ? -1 : a.field.t > b.field.t ? 1 : 0));
      return { body: { type: 'hash', rows, more: position.cursor !== '0' }, position };
    }
    case 'list': {
      const items = await session.listPage(db, key, position.offset, PAGE);
      const rows = items.map((value, i) => ({ index: position.offset + i, value: cell(value) }));
      position.offset += items.length;
      return { body: { type: 'list', rows, more: items.length === PAGE && position.offset < (head.length ?? Infinity) }, position };
    }
    case 'set': {
      const rows: { member: Cell }[] = [];
      do {
        const page = await session.setPage(db, key, position.cursor, PAGE);
        position.cursor = page.cursor;
        for (const m of page.members) {
          const id = m.toString('hex');
          if (position.seen.has(id)) continue;
          position.seen.add(id);
          rows.push({ member: cell(m) });
        }
      } while (position.cursor !== '0' && rows.length < PAGE);
      return { body: { type: 'set', rows, more: position.cursor !== '0' }, position };
    }
    case 'zset': {
      const items = await session.zsetPage(db, key, position.offset, PAGE);
      position.offset += items.length;
      return { body: { type: 'zset', rows: items.map((i) => ({ member: cell(i.member), score: i.score })), more: items.length === PAGE && position.offset < (head.length ?? Infinity) }, position };
    }
    case 'stream': {
      const entries = await session.streamPage(db, key, position.lastId, PAGE);
      if (entries.length > 0) position.lastId = entries[entries.length - 1].id;
      return {
        body: { type: 'stream', rows: entries.map((e) => ({ id: e.id, fields: e.fields.map((f) => ({ name: cell(f.name), value: cell(f.value) })) })), more: entries.length === PAGE },
        position,
      };
    }
    default:
      return { body: { type: 'unsupported', what: head.type }, position };
  }
}

/** The bytes of something the page points at: a hex id, or text typed. */
const bytesOf = (v: { text: string } | { hex: string }): Buffer => ('hex' in v ? Buffer.from(v.hex, 'hex') : Buffer.from(v.text, 'utf8'));

const TOMBSTONE = '__dbx_deleted__';

/** The commands a key operation is, for a read-only check and a confirmation. */
export function commandsOf(key: string, op: KeyOp): (string | Buffer)[][] {
  switch (op.op) {
    case 'setString':
      return [['SET', key, Buffer.from(op.text, 'utf8')]];
    case 'hset':
      return [['HSET', key, bytesOf(op.field), Buffer.from(op.value, 'utf8')]];
    case 'hdel':
      return [['HDEL', key, Buffer.from(op.hex, 'hex')]];
    case 'lset':
      return [['LSET', key, String(op.index), Buffer.from(op.value, 'utf8')]];
    case 'lpush':
      return [['LPUSH', key, Buffer.from(op.value, 'utf8')]];
    case 'rpush':
      return [['RPUSH', key, Buffer.from(op.value, 'utf8')]];
    case 'ldel':
      return [['LSET', key, String(op.index), TOMBSTONE], ['LREM', key, '1', TOMBSTONE]];
    case 'sadd':
      return [['SADD', key, Buffer.from(op.value, 'utf8')]];
    case 'srem':
      return [['SREM', key, Buffer.from(op.hex, 'hex')]];
    case 'zadd':
      return [['ZADD', key, op.score, bytesOf(op.member)]];
    case 'zrem':
      return [['ZREM', key, Buffer.from(op.hex, 'hex')]];
    case 'xadd':
      return [['XADD', key, '*', ...op.fields.flatMap((f) => [Buffer.from(f.name, 'utf8'), Buffer.from(f.value, 'utf8')])]];
    case 'xdel':
      return [['XDEL', key, op.id]];
  }
}

/** What is wrong with an operation before it is sent (a score that is not a number, a stream entry with no fields), or undefined. */
export function problemWith(op: KeyOp): string | undefined {
  if (op.op === 'zadd' && !/^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[+-]?inf)$/i.test(op.score.trim())) return `"${op.score}" is not a number.`;
  if (op.op === 'zadd' && ('text' in op.member ? op.member.text === '' : false)) return 'A member needs a name.';
  if (op.op === 'hset' && 'text' in op.field && op.field.text === '') return 'A field needs a name.';
  if (op.op === 'xadd' && (op.fields.length === 0 || op.fields.some((f) => f.name === ''))) return 'An entry needs at least one field, each with a name.';
  if ((op.op === 'lset' || op.op === 'ldel') && (!Number.isInteger(op.index) || op.index < 0)) return 'The index must be a whole number from 0.';
  return undefined;
}

/** Applies an operation. Throws what the server answered when it refuses (a wrong type, an index out of range). */
export async function applyOp(session: RedisSession, db: number, key: string, op: KeyOp, keepTtl = true): Promise<void> {
  const problem = problemWith(op);
  if (problem) throw new Error(problem);
  if (op.op === 'setString') {
    await session.setString(db, key, Buffer.from(op.text, 'utf8'), keepTtl);
    return;
  }
  if (op.op === 'zadd') {
    await session.call(db, ['ZADD', key, op.score.trim().replace(/^\+?inf$/i, '+inf').replace(/^-inf$/i, '-inf'), bytesOf(op.member)]);
    return;
  }
  const commands = commandsOf(key, op);
  const replies = await session.pipeline(db, commands);
  const failed = replies.find((r) => r instanceof Error);
  if (failed instanceof Error) throw failed;
}

/** A name for a copy of a key: `name:copy`, then `name:copy2` … the first that is free. */
export async function freeCopyName(session: RedisSession, db: number, key: string): Promise<string> {
  for (let i = 1; i < 1000; i++) {
    const name = i === 1 ? `${key}:copy` : `${key}:copy${i}`;
    if (Number(await session.call(db, ['EXISTS', name])) === 0) return name;
  }
  return `${key}:copy:${Date.now()}`;
}
