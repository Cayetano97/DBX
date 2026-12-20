import { bundleTranslator, setTranslator, tr } from '../shared/translate.ts';
// The thread that owns one SQLite connection (see sqliteHandle.ts). node:sqlite is synchronous and cannot be interrupted, and the data
// worker serves every connection there is, so each handle runs here: a slow statement then holds up nothing but itself. Requests come
// one at a time; rows leave in batches, a few ahead of what the other side has taken, and a request to stop is seen between rows
// (a flag in shared memory: the loop has no time to read messages) and while waiting for the other side.
import { parentPort, workerData } from 'node:worker_threads';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Cell } from '../shared/codec.ts';
import { formatCell, storageClass } from './sqliteSql.ts';
import type { Control, FromWorker, Param, RawValue, Request, StreamResult, WorkerError } from './sqliteProtocol.ts';

const port = parentPort!;
const flag = new Int32Array((workerData as { flag: SharedArrayBuffer }).flag);
setTranslator(bundleTranslator((workerData as { l10n?: Record<string, unknown> } | undefined)?.l10n));

/** Batches that may be on their way before the next one waits for the other side to take one. */
const AHEAD = 2;
/** A batch also ends when its text is about this long: a few huge values are not the same thing as thousands of small rows. */
const BATCH_CHARS = 4_000_000;
/** The rows of a catalog or a window are read with prepared statements that are kept: the same few are asked for over and over. */
const KEPT = 64;

let db: DatabaseSync | undefined;
const kept = new Map<string, StatementSync>();
let credits = AHEAD;
let wake: (() => void) | undefined;

const send = (message: FromWorker): void => port.postMessage(message);
const stopRequested = (): boolean => Atomics.load(flag, 0) !== 0;

function errorOf(err: unknown): WorkerError {
  const e = err as { message?: string; code?: string; errcode?: number; errstr?: string };
  return { message: e instanceof Error ? e.message : String(err), code: e?.code, errcode: e?.errcode, errstr: e?.errstr };
}

/** Whole numbers are bound as integers: a JavaScript number is a REAL to SQLite, and `LIMIT 5.0` or `x % 5.0` is not what was meant. */
const bind = (params: Param[]): (string | bigint | number | Uint8Array | null)[] => params.map((p) => (typeof p === 'number' && Number.isInteger(p) ? BigInt(p) : p));

function connection(): DatabaseSync {
  if (!db) throw new Error(tr('The database is not open.'));
  return db;
}

function prepared(sql: string): StatementSync {
  let statement = kept.get(sql);
  if (statement) {
    // most recently used last
    kept.delete(sql);
  } else {
    statement = connection().prepare(sql);
    if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
  }
  kept.set(sql, statement);
  return statement;
}

async function open(location: string, readOnly: boolean, busyMs: number): Promise<{ version: string }> {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    throw new Error(tr('This version of VS Code does not include node:sqlite (it needs VS Code 1.105 or later, which runs Node 22.13 or later).'));
  }
  // integers are read as BigInt (nothing past 2^53 loses a digit) and rows as arrays (no object per row)
  db = new sqlite.DatabaseSync(location, { readOnly, timeout: busyMs, enableForeignKeyConstraints: true, readBigInts: true, returnArrays: true });
  return { version: String((db.prepare('SELECT sqlite_version()').get() as unknown as unknown[])[0]) };
}

function rows(sql: string, params: Param[], raw: boolean): { rows: unknown[][] } {
  const all = prepared(sql).all(...bind(params)) as unknown as RawValue[][];
  if (raw) return { rows: all };
  return { rows: all.map((row) => row.map(formatCell)) };
}

const changes = (statement: StatementSync, params: Param[]): number => Number(statement.run(...bind(params)).changes);

/** Waits until a batch may be sent (or a stop is asked for). */
async function room(): Promise<void> {
  while (credits <= 0 && !stopRequested()) await new Promise<void>((resolve) => (wake = resolve));
}

async function stream(id: number, sql: string, params: Param[], batchRows: number): Promise<StreamResult> {
  const statement = connection().prepare(sql);
  const columns = statement.columns();
  if (columns.length === 0) return { columns: false, rows: 0, changes: changes(statement, params), cancelled: false };
  send({ id, event: 'columns', columns: columns.map((c) => ({ name: c.name, declared: c.type })) });
  credits = AHEAD;
  let batch: Cell[][] = [];
  let chars = 0;
  let count = 0;
  let first = true;
  let classes: (string | null)[] | undefined;
  const flush = (): void => {
    send({ id, event: 'rows', rows: batch, ...(first ? { classes } : {}) });
    first = false;
    credits--;
    batch = [];
    chars = 0;
  };
  // (a loop that ends early closes the iterator, which resets the statement: it must not go on holding the database's read lock)
  for (const row of statement.iterate(...bind(params)) as Iterable<RawValue[]>) {
    if (first && batch.length === 0) classes = row.map(storageClass);
    else if (first && classes) for (let c = 0; c < row.length; c++) classes[c] ??= storageClass(row[c]);
    const cells = row.map(formatCell);
    for (const cell of cells) if (cell !== null) chars += cell.length;
    batch.push(cells);
    count++;
    if (batch.length >= batchRows || chars >= BATCH_CHARS) {
      flush();
      await room();
      if (stopRequested()) return { columns: true, rows: count, changes: 0, cancelled: true };
    } else if ((batch.length & 127) === 0 && stopRequested()) return { columns: true, rows: count, changes: 0, cancelled: true };
  }
  if (batch.length > 0) flush();
  return { columns: true, rows: count, changes: 0, cancelled: false };
}

async function handle(request: Request): Promise<unknown> {
  switch (request.op) {
    case 'open':
      return open(request.location, request.readOnly, request.busyMs);
    case 'rows':
      return rows(request.sql, request.params, request.raw);
    case 'run':
      return { changes: changes(connection().prepare(request.sql), request.params) };
    case 'stream':
      return stream(request.id, request.sql, request.params, request.batchRows);
    case 'close':
      kept.clear();
      db?.close();
      db = undefined;
      return {};
  }
}

port.on('message', (message: Request | Control) => {
  if (!('op' in message)) {
    const control = message as unknown as { type?: string; l10n?: Record<string, unknown> };
    if (control.type === 'language') {
      setTranslator(bundleTranslator(control.l10n));
      return;
    }
    if (message.type === 'ack') credits++;
    wake?.();
    return;
  }
  void handle(message).then(
    (result) => send({ id: message.id, ok: true, result }),
    (err: unknown) => send({ id: message.id, ok: false, error: errorOf(err) }),
  );
});
