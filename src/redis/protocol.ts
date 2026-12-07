// Messages between the Redis pages (the key viewer and the console, webviews in editor tabs) and the extension host. Bytes that are not text travel as
// hexadecimal, so a field or a member is always found again exactly, whatever it holds.

/** A value as the page shows it: text when it is text, escaped bytes when it is not (then it is read only). */
export interface Cell {
  /** What is shown. */
  t: string;
  /** Not valid text: `t` is `\xNN` escapes and the cell cannot be edited as text. */
  b: boolean;
  /** The bytes as hex, to point at this cell in an operation. */
  h: string;
}

export interface KeyHead {
  key: string;
  type: string;
  /** Milliseconds to live; -1 is no expiry and -2 that the key is not there. */
  ttl: number;
  encoding?: string;
  memory?: number;
  length?: number;
}

export type KeyBody =
  | { type: 'string'; cell: Cell; size: number; /** Only the first bytes were read: it cannot be saved from here. */ truncated: boolean }
  | { type: 'hash'; rows: { field: Cell; value: Cell }[]; more: boolean }
  | { type: 'list'; rows: { index: number; value: Cell }[]; more: boolean }
  | { type: 'set'; rows: { member: Cell }[]; more: boolean }
  | { type: 'zset'; rows: { member: Cell; score: string }[]; more: boolean }
  | { type: 'stream'; rows: { id: string; fields: { name: Cell; value: Cell }[] }[]; more: boolean }
  | { type: 'unsupported'; what: string }
  | { type: 'none' };

export interface KeyInit {
  connection: string;
  environment?: string;
  db: number;
  readOnly: boolean;
  head: KeyHead;
  body: KeyBody;
}

export type KeyOp =
  | { op: 'setString'; text: string }
  | { op: 'hset'; field: { text: string } | { hex: string }; value: string }
  | { op: 'hdel'; hex: string }
  | { op: 'lset'; index: number; value: string }
  | { op: 'lpush' | 'rpush'; value: string }
  | { op: 'ldel'; index: number }
  | { op: 'sadd'; value: string }
  | { op: 'srem'; hex: string }
  | { op: 'zadd'; member: { text: string } | { hex: string }; score: string }
  | { op: 'zrem'; hex: string }
  | { op: 'xadd'; fields: { name: string; value: string }[] }
  | { op: 'xdel'; id: string };

export type ToKey =
  | { type: 'init'; init: KeyInit }
  /** The next page of the body, to put after the rows already shown. */
  | { type: 'append'; body: KeyBody }
  | { type: 'busy'; busy: boolean }
  | { type: 'error'; message: string }
  | { type: 'notice'; message: string };

export type FromKey =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'more' }
  | { type: 'op'; op: KeyOp }
  /** An empty text takes the expiry off. */
  | { type: 'ttl'; text: string }
  /** The host asks for the new name. */
  | { type: 'rename' }
  | { type: 'duplicate' }
  | { type: 'delete' }
  | { type: 'copy'; text: string; what: string }
  | { type: 'console' };

// ---- the console ----

export interface ConsoleEntry {
  id: number;
  /** What was typed. */
  command: string;
  /** What came back, as redis-cli would print it. */
  text: string;
  ok: boolean;
  ms: number;
  /** The reply as JSON-like data, for copying. */
  data?: unknown;
}

export interface ConsoleInit {
  connection: string;
  environment?: string;
  db: number;
  readOnly: boolean;
  version: string;
  history: string[];
  /** What the title says after the connection's name; the default is Redis's own (version and database). Other engines that use this page say theirs. */
  label?: string;
  /** The hint in the empty input. */
  placeholder?: string;
}

export type ToConsole = { type: 'init'; init: ConsoleInit } | { type: 'result'; entry: ConsoleEntry } | { type: 'busy'; busy: boolean } | { type: 'label'; label: string };

export type FromConsole = { type: 'ready' } | { type: 'run'; text: string } | { type: 'cancel' } | { type: 'copy'; text: string; what: string };
