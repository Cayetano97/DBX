import { tr } from '../shared/translate.ts';
// Reads what is typed in a MongoDB console or in the filter box of a collection: `db.users.find({ age: { $gt: 30 } }).sort({ name: 1 }).limit(5)`,
// `use shop`, `show collections`, or only a document `{ _id: ObjectId("…"), when: ISODate("2024-01-01") }`. It is a reader of data, not of code: objects, arrays,
// strings, numbers, regular expressions and the constructors a shell offers for BSON types (ObjectId, ISODate, NumberLong…). Nothing is ever evaluated.
// The values come out as Extended JSON (`{ $oid: … }`, `{ $date: … }`), which the driver's `EJSON.deserialize` turns into BSON types. Pure.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface ChainCall {
  name: string;
  args: Json[];
}

export type Statement =
  /** `db.<collection>.<method>(args)` followed by cursor modifiers. */
  | { kind: 'collection'; collection: string; method: string; args: Json[]; chain: ChainCall[]; text: string }
  /** `db.<method>(args)`: runCommand, getCollectionNames, dropDatabase… */
  | { kind: 'db'; method: string; args: Json[]; chain: ChainCall[]; text: string }
  | { kind: 'use'; database: string; text: string }
  | { kind: 'show'; what: 'dbs' | 'collections'; text: string };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

class Fail extends Error {}

type NoText<T> = T extends unknown ? Omit<T, 'text'> : never;

const IDENT_START = /[A-Za-z_$]/;
const IDENT = /[A-Za-z0-9_$]/;

class Reader {
  pos = 0;
  readonly src: string;
  constructor(src: string) {
    this.src = src;
  }

  fail(message: string, at = this.pos): never {
    const before = this.src.slice(0, at);
    const line = before.split('\n').length;
    const col = at - before.lastIndexOf('\n');
    throw new Fail(tr('{0} (line {1}, column {2})', tr(message), line, col));
  }

  get done(): boolean {
    return this.pos >= this.src.length;
  }

  peek(): string {
    return this.src[this.pos] ?? '';
  }

  /** Skips spaces, newlines and comments. Returns true when it skipped at least one newline. */
  skip(): boolean {
    let newline = false;
    for (;;) {
      const c = this.peek();
      if (c === '\n') newline = true;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '﻿') this.pos++;
      else if (c === '/' && this.src[this.pos + 1] === '/') {
        while (!this.done && this.peek() !== '\n') this.pos++;
      } else if (c === '/' && this.src[this.pos + 1] === '*') {
        const end = this.src.indexOf('*/', this.pos + 2);
        if (end < 0) this.fail(tr('A comment is not closed'));
        if (this.src.slice(this.pos, end).includes('\n')) newline = true;
        this.pos = end + 2;
      } else return newline;
    }
  }

  eat(c: string): boolean {
    this.skip();
    if (this.peek() === c) {
      this.pos++;
      return true;
    }
    return false;
  }

  expect(c: string, what = `"${c}"`): void {
    if (!this.eat(c)) this.fail(this.done ? tr('Expected {0} but the text ends', what) : tr('Expected {0} but found "{1}"', what, this.peek()));
  }

  ident(): string | undefined {
    this.skip();
    if (!IDENT_START.test(this.peek())) return undefined;
    const start = this.pos;
    while (IDENT.test(this.peek())) this.pos++;
    return this.src.slice(start, this.pos);
  }

  string(): string {
    const quote = this.src[this.pos++];
    let out = '';
    for (;;) {
      if (this.done) this.fail(tr('A string is not closed'));
      const c = this.src[this.pos++];
      if (c === quote) return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.src[this.pos++];
      switch (e) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'v': out += '\v'; break;
        case '0': out += '\0'; break;
        case 'u': {
          const hex = this.src.slice(this.pos, this.pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail(tr('A \\u escape needs four hexadecimal digits'));
          out += String.fromCharCode(parseInt(hex, 16));
          this.pos += 4;
          break;
        }
        case 'x': {
          const hex = this.src.slice(this.pos, this.pos + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail(tr('A \\x escape needs two hexadecimal digits'));
          out += String.fromCharCode(parseInt(hex, 16));
          this.pos += 2;
          break;
        }
        case undefined: this.fail(tr('A string is not closed')); break;
        case '\n': break;
        default: out += e;
      }
    }
  }
}

const num = (s: string): Json => ({ $numberDouble: s });

/** The constructors of a shell for BSON values, and what each becomes in Extended JSON. */
const CONSTRUCTORS: Record<string, (args: Json[], fail: (m: string) => never) => Json> = {
  ObjectId: (a, fail) => {
    if (a.length === 0) return { $oid: generateObjectId() };
    if (typeof a[0] !== 'string' || !/^[0-9a-fA-F]{24}$/.test(a[0])) fail(tr('ObjectId takes a string of 24 hexadecimal characters'));
    return { $oid: (a[0] as string).toLowerCase() };
  },
  ISODate: (a, fail) => date(a, fail),
  Date: (a, fail) => date(a, fail),
  NumberLong: (a, fail) => {
    const v = a[0];
    if (typeof v === 'number' && Number.isInteger(v)) return { $numberLong: String(v) };
    if (typeof v === 'string' && /^-?\d+$/.test(v)) return { $numberLong: v };
    return fail(tr('NumberLong takes a whole number or a string of digits'));
  },
  Long: (a, fail) => CONSTRUCTORS.NumberLong(a, fail),
  NumberInt: (a, fail) => {
    const v = typeof a[0] === 'string' ? Number(a[0]) : a[0];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < -2147483648 || v > 2147483647) fail(tr('NumberInt takes a whole number that fits in 32 bits'));
    return { $numberInt: String(v) };
  },
  Int32: (a, fail) => CONSTRUCTORS.NumberInt(a, fail),
  NumberDecimal: (a, fail) => {
    const v = a[0];
    if (typeof v === 'number') return { $numberDecimal: String(v) };
    if (typeof v !== 'string' || !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$|^[-+]?(Infinity|NaN)$/.test(v)) fail(tr('NumberDecimal takes a number as a string, like NumberDecimal("12.50")'));
    return { $numberDecimal: v as string };
  },
  Decimal128: (a, fail) => CONSTRUCTORS.NumberDecimal(a, fail),
  Double: (a, fail) => {
    if (typeof a[0] !== 'number') fail(tr('Double takes a number'));
    return num(String(a[0]));
  },
  UUID: (a, fail) => {
    if (typeof a[0] !== 'string' || !/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/.test(a[0])) fail(tr('UUID takes a string like "123e4567-e89b-12d3-a456-426614174000"'));
    const h = (a[0] as string).replaceAll('-', '').toLowerCase();
    return { $uuid: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
  },
  BinData: (a, fail) => {
    if (typeof a[0] !== 'number' || typeof a[1] !== 'string') fail(tr('BinData takes a subtype and a base64 string: BinData(0, "…")'));
    return { $binary: { base64: a[1] as string, subType: (a[0] as number).toString(16).padStart(2, '0') } };
  },
  Timestamp: (a, fail) => {
    if (typeof a[0] !== 'number' || typeof a[1] !== 'number') fail(tr('Timestamp takes seconds and an increment: Timestamp(1700000000, 1)'));
    return { $timestamp: { t: a[0] as number, i: a[1] as number } };
  },
  MinKey: () => ({ $minKey: 1 }),
  MaxKey: () => ({ $maxKey: 1 }),
  RegExp: (a, fail) => {
    if (typeof a[0] !== 'string') fail(tr('RegExp takes a pattern string and optional flags'));
    return { $regularExpression: { pattern: a[0] as string, options: typeof a[1] === 'string' ? a[1] : '' } };
  },
};

let counter = Math.floor(Math.random() * 0xffffff);
function generateObjectId(): string {
  const time = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  let random = '';
  for (let i = 0; i < 5; i++) random += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  counter = (counter + 1) & 0xffffff;
  return time + random + counter.toString(16).padStart(6, '0');
}

function date(a: Json[], fail: (m: string) => never): Json {
  if (a.length === 0) return { $date: new Date().toISOString() };
  const v = a[0];
  if (typeof v === 'number') return { $date: new Date(v).toISOString() };
  if (typeof v === 'string') {
    // a date without a zone is UTC, as in mongosh's ISODate
    const text = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00.000Z` : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
    const t = Date.parse(text);
    if (Number.isNaN(t)) fail(tr('"{0}" is not a date. Write it as ISODate("2024-01-31") or ISODate("2024-01-31T10:30:00Z")', v));
    return { $date: new Date(t).toISOString() };
  }
  if (typeof v === 'object' && v !== null && !Array.isArray(v) && '$date' in v) return v;
  return fail(tr('A date is a string or a number of milliseconds'));
}

function readValue(r: Reader, depth = 0): Json {
  if (depth > 64) r.fail(tr('The value is nested too deeply'));
  r.skip();
  const c = r.peek();
  if (c === '{') return readObject(r, depth);
  if (c === '[') {
    r.pos++;
    const out: Json[] = [];
    for (;;) {
      if (r.eat(']')) return out;
      if (out.length > 0) {
        r.expect(',', '"," or "]"');
        if (r.eat(']')) return out;
      }
      out.push(readValue(r, depth + 1));
    }
  }
  if (c === '"' || c === "'") return r.string();
  if (c === '`') r.fail(tr('Template strings are not supported: use "…" or \'…\''));
  if (c === '/') return readRegex(r);
  if (/[0-9.+-]/.test(c)) return readNumber(r);
  if (IDENT_START.test(c)) {
    const at = r.pos;
    let name = r.ident() as string;
    if (name === 'new') {
      name = r.ident() ?? r.fail(tr('Expected a type after "new"'));
    }
    switch (name) {
      case 'true': return true;
      case 'false': return false;
      case 'null':
      case 'undefined': return null;
      case 'NaN': return num('NaN');
      case 'Infinity': return num('Infinity');
    }
    r.skip();
    if (r.peek() === '(') {
      const ctor = Object.hasOwn(CONSTRUCTORS, name) ? CONSTRUCTORS[name] : undefined;
      if (!ctor) r.fail(tr('"{0}" is not supported: only data can be written here, not code. Supported: {1}', name, Object.keys(CONSTRUCTORS).join(', ')), at);
      r.pos++;
      const args = readArgs(r, depth + 1);
      return ctor(args, (m) => r.fail(m, at));
    }
    // a date written `Date` without parentheses is not data
    return r.fail(tr('"{0}" is not a value: strings need quotes, and code (functions, variables) cannot be run here', name), at);
  }
  return r.fail(r.done ? tr('A value is missing') : tr('Unexpected "{0}"', c));
}

/** The arguments after "(": up to and including ")". */
function readArgs(r: Reader, depth = 0): Json[] {
  const out: Json[] = [];
  for (;;) {
    if (r.eat(')')) return out;
    if (out.length > 0) {
      r.expect(',', '"," or ")"');
      if (r.eat(')')) return out;
    }
    out.push(readValue(r, depth));
  }
}

function readObject(r: Reader, depth: number): Json {
  r.pos++;
  const out: { [key: string]: Json } = {};
  let first = true;
  for (;;) {
    if (r.eat('}')) return out;
    if (!first) {
      r.expect(',', '"," or "}"');
      if (r.eat('}')) return out;
    }
    first = false;
    r.skip();
    const at = r.pos;
    const c = r.peek();
    let key: string;
    if (c === '"' || c === "'") key = r.string();
    else if (/[0-9]/.test(c)) {
      const start = r.pos;
      while (/[0-9.]/.test(r.peek())) r.pos++;
      key = r.src.slice(start, r.pos);
    } else key = r.ident() ?? r.fail(r.done ? tr('A field name is missing') : tr('Expected a field name but found "{0}"', c));
    r.expect(':', '":" after the field name');
    if (key === '__proto__') r.fail(tr('"__proto__" cannot be a field name'), at);
    out[key] = readValue(r, depth + 1);
  }
}

function readNumber(r: Reader): Json {
  const m = /^[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(r.src.slice(r.pos));
  if (!m) {
    // -Infinity
    const inf = /^[+-]Infinity/.exec(r.src.slice(r.pos));
    if (inf) {
      r.pos += inf[0].length;
      return num(inf[0][0] === '-' ? '-Infinity' : 'Infinity');
    }
    return r.fail(tr('Not a number'));
  }
  r.pos += m[0].length;
  const n = Number(m[0].replace(/^\+/, ''));
  if (!Number.isFinite(n)) r.fail(tr('The number is too large'));
  return n;
}

function readRegex(r: Reader): Json {
  const start = r.pos++;
  let pattern = '';
  let inClass = false;
  for (;;) {
    if (r.done || r.peek() === '\n') r.fail(tr('A regular expression is not closed'), start);
    const c = r.src[r.pos++];
    if (c === '\\') {
      const next = r.src[r.pos++] ?? '';
      // an escaped slash is only how a literal writes a slash: the pattern has it plain
      pattern += next === '/' ? '/' : c + next;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) break;
    pattern += c;
  }
  const flags = /^[gimsuyx]*/.exec(r.src.slice(r.pos))?.[0] ?? '';
  r.pos += flags.length;
  return { $regularExpression: { pattern, options: flags.replaceAll('g', '').replaceAll('y', '') } };
}

/** One value, and nothing after it. */
export function parseValue(text: string): Parsed<Json> {
  const r = new Reader(text);
  try {
    const value = readValue(r);
    r.skip();
    if (r.eat(';')) r.skip();
    if (!r.done) r.fail(tr('Unexpected "{0}" after the value', r.peek()));
    return { ok: true, value };
  } catch (err) {
    if (err instanceof Fail) return { ok: false, error: err.message };
    throw err;
  }
}

/** A text that may be empty (a filter box): empty is `{}`; must be a document. */
export function parseDocument(text: string, what = 'document'): Parsed<{ [key: string]: Json }> {
  if (text.trim() === '') return { ok: true, value: {} };
  const parsed = parseValue(text);
  if (!parsed.ok) return parsed;
  if (typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) return { ok: false, error: `The ${what} must be an object like { field: value }` };
  return { ok: true, value: parsed.value };
}

/** Several documents: a JSON array, or an object, or objects one after the other. */
export function parseDocuments(text: string): Parsed<{ [key: string]: Json }[]> {
  const r = new Reader(text);
  try {
    const docs: { [key: string]: Json }[] = [];
    r.skip();
    if (r.peek() === '[') {
      const value = readValue(r);
      r.skip();
      if (!r.done) r.fail(tr('Unexpected "{0}" after the list', r.peek()));
      for (const v of value as Json[]) {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) r.fail(tr('Every item of the list must be an object'));
        docs.push(v as { [key: string]: Json });
      }
    } else {
      while (!r.done) {
        r.skip();
        if (r.done) break;
        if (r.peek() !== '{') r.fail(tr('Expected a document but found "{0}"', r.peek()));
        docs.push(readValue(r) as { [key: string]: Json });
        r.skip();
        while (r.peek() === ',' || r.peek() === ';') {
          r.pos++;
          r.skip();
        }
      }
    }
    if (docs.length === 0) r.fail(tr('There is no document in the text'));
    return { ok: true, value: docs };
  } catch (err) {
    if (err instanceof Fail) return { ok: false, error: err.message };
    throw err;
  }
}

/** A sort (`{ a: 1, b: -1 }`) or a projection box: empty or a document. */
export const parseOptionalDocument = (text: string, what: string): Parsed<{ [key: string]: Json } | undefined> => {
  if (text.trim() === '') return { ok: true, value: undefined };
  return parseDocument(text, what);
};

// ---- statements ----

const END = /^[;\s]*$/;

function readStatement(r: Reader): Statement {
  r.skip();
  const start = r.pos;
  const first = r.ident();
  if (first === undefined) r.fail(tr('Expected a command like db.collection.find() but found "{0}"', r.peek()));
  const finish = (s: NoText<Statement>): Statement => ({ ...s, text: r.src.slice(start, r.pos).trim() }) as Statement;
  if (first === 'use') {
    r.skip();
    const name = r.peek() === '"' || r.peek() === "'" ? r.string() : (r.ident() ?? r.fail(tr('Expected a database name: use shop')));
    return finish({ kind: 'use', database: name });
  }
  if (first === 'show') {
    const what = (r.ident() ?? '').toLowerCase();
    if (what === 'dbs' || what === 'databases') return finish({ kind: 'show', what: 'dbs' });
    if (what === 'collections' || what === 'tables') return finish({ kind: 'show', what: 'collections' });
    r.fail(tr('Only "show dbs" and "show collections" are supported'));
  }
  if (first !== 'db') r.fail(tr('A command starts with db (db.collection.find()), use or show; found "{0}"', first), start);
  r.expect('.', '"." after db');
  r.skip();
  const at = r.pos;
  const name = r.ident() ?? r.fail(tr('Expected a collection or a method after "db."'));
  // db.getCollection("a.b").find() and db.name.find() are the same thing
  let collection: string | undefined;
  r.skip();
  if (name === 'getCollection' && r.peek() === '(') {
    r.pos++;
    const args = readArgs(r);
    if (typeof args[0] !== 'string' || args.length !== 1) r.fail(tr('getCollection takes the name of the collection as a string'), at);
    collection = args[0];
  } else if (r.peek() === '(') {
    r.pos++;
    const args = readArgs(r);
    // a db method: runCommand, getCollectionNames…
    const chain = readChain(r);
    return finish({ kind: 'db', method: name, args, chain });
  } else if (r.peek() === '[') {
    r.fail(tr('Write db.getCollection("name") for a collection whose name has special characters'), r.pos);
  } else collection = name;
  r.expect('.', `"." and a method after the collection (db.${collection}.find())`);
  r.skip();
  const method = r.ident() ?? r.fail(tr('Expected a method like find'));
  r.skip();
  if (r.peek() !== '(') r.fail(tr('Expected "(" after {0}', method), r.pos);
  r.pos++;
  const args = readArgs(r);
  const chain = readChain(r);
  return finish({ kind: 'collection', collection, method, args, chain });
}

function readChain(r: Reader): ChainCall[] {
  const chain: ChainCall[] = [];
  for (;;) {
    const save = r.pos;
    r.skip();
    if (r.peek() !== '.') {
      r.pos = save;
      return chain;
    }
    r.pos++;
    const name = r.ident() ?? r.fail(tr('Expected a method after "."'));
    r.skip();
    if (r.peek() !== '(') r.fail(tr('Expected "(" after .{0}', name));
    r.pos++;
    chain.push({ name, args: readArgs(r) });
  }
}

/** The statements of a console text: separated by `;` or by line breaks between complete statements. */
export function parseStatements(text: string): Parsed<Statement[]> {
  const r = new Reader(text);
  try {
    const out: Statement[] = [];
    for (;;) {
      r.skip();
      while (r.peek() === ';') {
        r.pos++;
        r.skip();
      }
      if (r.done) break;
      out.push(readStatement(r));
      // the next statement starts after `;` or on another line
      const before = r.pos;
      const newline = r.skip();
      if (!r.done && r.peek() !== ';' && !newline && r.pos === before) r.fail(tr('Unexpected "{0}" after the command', r.peek()));
      if (!r.done && r.peek() !== ';' && !newline) r.fail(tr('Unexpected "{0}" after the command: separate commands with ";" or a new line', r.peek()));
    }
    if (out.length === 0) return { ok: false, error: 'Nothing to run.' };
    return { ok: true, value: out };
  } catch (err) {
    if (err instanceof Fail) return { ok: false, error: err.message };
    throw err;
  }
}

export const isBlank = (text: string): boolean => END.test(text);
