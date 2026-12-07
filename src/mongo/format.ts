// Documents as text, the way a MongoDB shell writes them (`ObjectId("…")`, `ISODate("…")`, `NumberLong("…")`), from the Extended JSON the driver gives
// (`{ $oid: … }`, `{ $date: … }`). The shell parser reads this text back, so what is shown can be edited and saved. Also the pure part of an edit: which
// fields of a document changed. Pure.
import type { Json } from './shell.ts';

type Obj = { [key: string]: Json };

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const quote = (s: string): string => JSON.stringify(s);
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A value of Extended JSON that stands for one BSON value, written as a constructor; undefined when the object is an ordinary document. */
function special(o: Obj): string | undefined {
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const [k] = keys;
    const v = o[k];
    switch (k) {
      case '$oid': return typeof v === 'string' ? `ObjectId(${quote(v)})` : undefined;
      case '$date': {
        const ms = isObject(v) && typeof v.$numberLong === 'string' ? Number(v.$numberLong) : typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN;
        return Number.isNaN(ms) || Math.abs(ms) > 8.64e15 ? undefined : `ISODate(${quote(new Date(ms).toISOString())})`;
      }
      case '$numberInt': return typeof v === 'string' ? v : undefined;
      case '$numberLong': return typeof v === 'string' ? `NumberLong(${quote(v)})` : undefined;
      case '$numberDecimal': return typeof v === 'string' ? `NumberDecimal(${quote(v)})` : undefined;
      case '$numberDouble': {
        if (typeof v !== 'string') return undefined;
        if (v === 'NaN' || v === 'Infinity' || v === '-Infinity') return v;
        // a double that looks like a whole number would be read back as an integer: it is written as what it is
        return Number.isInteger(Number(v)) ? `Double(${Number(v)})` : v;
      }
      case '$uuid': return typeof v === 'string' ? `UUID(${quote(v)})` : undefined;
      case '$minKey': return 'MinKey()';
      case '$maxKey': return 'MaxKey()';
      case '$regularExpression':
        return isObject(v) && typeof v.pattern === 'string' ? `/${v.pattern.replaceAll('/', '\\/')}/${typeof v.options === 'string' ? v.options : ''}` : undefined;
      case '$timestamp': return isObject(v) && typeof v.t === 'number' && typeof v.i === 'number' ? `Timestamp(${v.t}, ${v.i})` : undefined;
      case '$binary':
        return isObject(v) && typeof v.base64 === 'string' && typeof v.subType === 'string' ? (v.subType === '04' ? undefined : `BinData(${parseInt(v.subType, 16)}, ${quote(v.base64)})`) : undefined;
    }
  }
  return undefined;
}

/** Writes a value as shell text. `indent` is the width of one level; 0 writes it on one line. */
export function toShell(value: Json, indent = 2, level = 0): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
  if (typeof value === 'boolean') return String(value);
  const nl = indent > 0 ? `\n${' '.repeat(indent * (level + 1))}` : ' ';
  const end = indent > 0 ? `\n${' '.repeat(indent * level)}` : ' ';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    // short lists of plain values stay on a line
    const parts = value.map((v) => toShell(v, indent, level + 1));
    if (indent > 0 && parts.every((p) => !p.includes('\n')) && parts.join(', ').length <= 72) return `[${parts.join(', ')}]`;
    return `[${nl}${parts.join(`,${nl}`)}${end}]`;
  }
  const s = special(value);
  if (s !== undefined) return s;
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  const lines = entries.map(([k, v]) => `${IDENT.test(k) ? k : quote(k)}: ${toShell(v, indent, level + 1)}`);
  return `{${nl}${lines.join(`,${nl}`)}${end}}`;
}

/** A value for a table cell: scalars as they are, anything else as one line, cut. */
export function toCell(value: Json | undefined, max = 120): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}…` : value;
  const text = toShell(value, 0);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The BSON type a value has, for the badge next to a field. */
export function typeOf(value: Json | undefined): string {
  if (value === undefined) return '';
  if (value === null) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (Array.isArray(value)) return 'array';
  const keys = Object.keys(value);
  if (keys.length === 1) {
    switch (keys[0]) {
      case '$oid': return 'objectId';
      case '$date': return 'date';
      case '$numberInt': return 'int';
      case '$numberLong': return 'long';
      case '$numberDouble': return 'double';
      case '$numberDecimal': return 'decimal';
      case '$uuid': return 'uuid';
      case '$binary': return 'binData';
      case '$regularExpression': return 'regex';
      case '$timestamp': return 'timestamp';
      case '$minKey': return 'minKey';
      case '$maxKey': return 'maxKey';
    }
  }
  return 'object';
}

// ---- what changed in an edit ----

const same = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
/** A field name that can be part of a dotted path in `$set`. */
const pathSafe = (k: string): boolean => k !== '' && !k.includes('.') && !k.startsWith('$');

export interface Changes {
  set: Obj;
  unset: string[];
}

/** The fields that differ between the document as it was shown and as it was edited, as `$set` and `$unset` paths. A document nested in a field is compared field by field, so
 *  what was not touched keeps the type it has on the server. */
export function diffDocument(before: Obj, after: Obj): Changes {
  const set: Obj = {};
  const unset: string[] = [];
  const walk = (a: Obj, b: Obj, prefix: string): void => {
    for (const k of Object.keys(a)) {
      if (!(k in b)) unset.push(prefix + k);
    }
    for (const [k, v] of Object.entries(b)) {
      const old = a[k];
      if (k in a && same(old, v)) continue;
      const nested = isObject(old) && isObject(v) && special(old) === undefined && special(v) === undefined && Object.keys(v).length > 0 && Object.keys(old).length > 0 && Object.keys({ ...old, ...v }).every(pathSafe);
      if (nested) walk(old as Obj, v, `${prefix}${k}.`);
      else set[prefix + k] = v;
    }
  };
  walk(before, after, '');
  return { set, unset };
}
