// What SQLite's PRAGMAs do not say about a table, read from the text of its CREATE statement: the names of its constraints, its CHECKs, its
// collations, the expressions of generated columns, the options after the closing parenthesis (WITHOUT ROWID, STRICT), the WHERE of a partial
// index, when a trigger fires. SQLite keeps that text as it was written, so it is read with the tokenizer, and cautiously: anything this does
// not recognise gives `undefined` and the caller says what it could not read (a note on the table) instead of guessing. Pure.
import { tokenize, upper, type Token } from '../sql/tokenize.ts';

export interface ParsedReference {
  table: string;
  columns: string[];
  onDelete?: string;
  onUpdate?: string;
  deferrable?: 'immediate' | 'deferred';
}

export interface ParsedColumn {
  name: string;
  /** As written (`decimal(10, 2)`); empty when there is none. */
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  /** The name of the constraint that made it the primary key, when it has one. */
  primaryKeyName?: string;
  autoincrement: boolean;
  unique: boolean;
  uniqueName?: string;
  checks: { name?: string; expr: string }[];
  collation?: string;
  generated?: { expr: string; stored: boolean };
  references?: ParsedReference & { name?: string };
  /** An ON CONFLICT clause was there: what it asks for is not in the model. */
  conflict: boolean;
}

export interface ParsedConstraint {
  kind: 'primary' | 'unique' | 'check' | 'foreign';
  name?: string;
  columns: string[];
  expr?: string;
  ref?: ParsedReference;
  conflict: boolean;
}

export interface ParsedTable {
  columns: ParsedColumn[];
  constraints: ParsedConstraint[];
  withoutRowid: boolean;
  strict: boolean;
}

const significant = (sql: string): Token[] => tokenize(sql, 'sqlite').filter((t) => t.kind !== 'comment');

/** A name as written (`"a""b"`, `[a]`, `` `a` ``, `'a'` or bare) without its quotes. */
export function unquoteName(text: string): string {
  const open = text[0];
  if (text.length >= 2 && (open === '"' || open === "'" || open === '`')) return text.slice(1, -1).replaceAll(open + open, open);
  if (text.length >= 2 && open === '[') return text.slice(1, -1).replaceAll(']]', ']');
  return text;
}

class Cursor {
  readonly sql: string;
  readonly tokens: Token[];
  at = 0;

  constructor(sql: string, tokens: Token[]) {
    this.sql = sql;
    this.tokens = tokens;
  }

  get done(): boolean {
    return this.at >= this.tokens.length;
  }

  text(i = this.at): string {
    const t = this.tokens[i];
    return t ? this.sql.slice(t.start, t.end) : '';
  }

  /** The word at `i` in upper case ('' when it is not a word). */
  word(i = this.at): string {
    const t = this.tokens[i];
    return t && t.kind === 'word' ? upper(this.sql, t) : '';
  }

  punct(c: string, i = this.at): boolean {
    const t = this.tokens[i];
    return t !== undefined && t.kind === 'punct' && this.sql[t.start] === c;
  }

  isName(i = this.at): boolean {
    const t = this.tokens[i];
    return t !== undefined && (t.kind === 'word' || t.kind === 'quoted' || t.kind === 'string');
  }

  name(): string | undefined {
    if (!this.isName()) return undefined;
    return unquoteName(this.text(this.at++));
  }

  /** Takes the word if it is that one. */
  eat(word: string): boolean {
    if (this.word() !== word) return false;
    this.at++;
    return true;
  }

  /** The index of the `)` that closes the `(` at `open`, or -1. */
  close(open: number): number {
    let depth = 0;
    for (let i = open; i < this.tokens.length; i++) {
      if (this.punct('(', i)) depth++;
      else if (this.punct(')', i) && --depth === 0) return i;
    }
    return -1;
  }

  /** The text strictly between the parentheses at `open` and `close`. */
  inside(open: number, close: number): string {
    if (close === open + 1) return '';
    return this.sql.slice(this.tokens[open + 1].start, this.tokens[close - 1].end).trim();
  }

  /** The token ranges between the commas that are directly inside the parentheses at `open`..`close`. */
  items(open: number, close: number): [number, number][] {
    const out: [number, number][] = [];
    let depth = 0;
    let from = open + 1;
    for (let i = open + 1; i < close; i++) {
      if (this.punct('(', i)) depth++;
      else if (this.punct(')', i)) depth--;
      else if (depth === 0 && this.punct(',', i)) {
        out.push([from, i]);
        from = i + 1;
      }
    }
    if (from < close) out.push([from, close]);
    return out;
  }
}

/** `ON CONFLICT x` at the cursor, if it is there. */
function conflict(c: Cursor): boolean {
  if (c.word() !== 'ON' || c.word(c.at + 1) !== 'CONFLICT') return false;
  c.at += 3;
  return true;
}

/** `REFERENCES t (a, b) ON DELETE x ...` after the word REFERENCES. */
function reference(c: Cursor): ParsedReference | undefined {
  const table = c.name();
  if (table === undefined) return undefined;
  const ref: ParsedReference = { table, columns: [] };
  if (c.punct('(')) {
    const close = c.close(c.at);
    if (close < 0) return undefined;
    ref.columns = c.items(c.at, close).map(([from]) => unquoteName(c.text(from)));
    c.at = close + 1;
  }
  for (;;) {
    const w = c.word();
    if (w === 'ON') {
      const event = c.word(c.at + 1);
      if (event !== 'DELETE' && event !== 'UPDATE') return undefined;
      c.at += 2;
      const first = c.word();
      let action: string;
      if (first === 'SET' || first === 'NO') {
        action = `${first} ${c.word(c.at + 1)}`;
        c.at += 2;
      } else {
        action = first;
        c.at++;
      }
      if (event === 'DELETE') ref.onDelete = action.toLowerCase();
      else ref.onUpdate = action.toLowerCase();
    } else if (w === 'MATCH') c.at += 2;
    else if (w === 'DEFERRABLE' || (w === 'NOT' && c.word(c.at + 1) === 'DEFERRABLE')) {
      const not = w === 'NOT';
      c.at += not ? 2 : 1;
      if (!not) ref.deferrable = 'immediate';
      if (c.word() === 'INITIALLY') {
        if (!not) ref.deferrable = c.word(c.at + 1) === 'DEFERRED' ? 'deferred' : 'immediate';
        c.at += 2;
      }
    } else return ref;
  }
}

/** Words that end a column's type and start what it must satisfy. */
const COLUMN_CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS']);

function column(sql: string, c: Cursor, from: number, to: number): ParsedColumn | undefined {
  const tokens = c.tokens.slice(from, to);
  const sub = new Cursor(sql, tokens);
  const name = sub.name();
  if (name === undefined) return undefined;
  const col: ParsedColumn = { name, type: '', notNull: false, primaryKey: false, autoincrement: false, unique: false, checks: [], conflict: false };
  // the type: everything up to the first constraint (a type has words, numbers and a parenthesised size)
  const typeStart = sub.at;
  let depth = 0;
  while (!sub.done) {
    if (sub.punct('(')) depth++;
    else if (sub.punct(')')) depth--;
    else if (depth === 0 && COLUMN_CONSTRAINT.has(sub.word())) break;
    sub.at++;
  }
  if (sub.at > typeStart) col.type = sql.slice(tokens[typeStart].start, tokens[sub.at - 1].end).replace(/\s+/g, ' ');
  let constraintName: string | undefined;
  while (!sub.done) {
    const w = sub.word();
    const named = constraintName;
    if (w === 'CONSTRAINT') {
      sub.at++;
      constraintName = sub.name();
      if (constraintName === undefined) return undefined;
      continue;
    }
    constraintName = undefined;
    if (w === 'PRIMARY' && sub.word(sub.at + 1) === 'KEY') {
      sub.at += 2;
      col.primaryKey = true;
      col.primaryKeyName = named;
      if (sub.word() === 'ASC' || sub.word() === 'DESC') sub.at++;
      if (conflict(sub)) col.conflict = true;
      if (sub.eat('AUTOINCREMENT')) col.autoincrement = true;
    } else if (w === 'NOT' && sub.word(sub.at + 1) === 'NULL') {
      sub.at += 2;
      col.notNull = true;
      if (conflict(sub)) col.conflict = true;
    } else if (w === 'NULL') sub.at++;
    else if (w === 'UNIQUE') {
      sub.at++;
      col.unique = true;
      col.uniqueName = named;
      if (conflict(sub)) col.conflict = true;
    } else if (w === 'CHECK') {
      sub.at++;
      if (!sub.punct('(')) return undefined;
      const close = sub.close(sub.at);
      if (close < 0) return undefined;
      col.checks.push({ name: named, expr: sub.inside(sub.at, close) });
      sub.at = close + 1;
    } else if (w === 'DEFAULT') {
      sub.at++;
      if (sub.punct('(')) {
        const close = sub.close(sub.at);
        if (close < 0) return undefined;
        sub.at = close + 1;
      } else {
        if (sub.punct('+') || sub.punct('-')) sub.at++;
        sub.at++;
      }
    } else if (w === 'COLLATE') {
      sub.at++;
      col.collation = sub.name();
      if (col.collation === undefined) return undefined;
    } else if (w === 'REFERENCES') {
      sub.at++;
      const ref = reference(sub);
      if (!ref) return undefined;
      col.references = { ...ref, name: named };
    } else if (w === 'GENERATED' || w === 'AS') {
      if (w === 'GENERATED') {
        if (sub.word(sub.at + 1) !== 'ALWAYS') return undefined;
        sub.at += 2;
      }
      if (!sub.eat('AS') || !sub.punct('(')) return undefined;
      const close = sub.close(sub.at);
      if (close < 0) return undefined;
      col.generated = { expr: sub.inside(sub.at, close), stored: false };
      sub.at = close + 1;
      if (sub.eat('STORED')) col.generated.stored = true;
      else sub.eat('VIRTUAL');
    } else return undefined;
  }
  return col;
}

function tableConstraint(sql: string, c: Cursor, from: number, to: number): ParsedConstraint | undefined {
  const sub = new Cursor(sql, c.tokens.slice(from, to));
  let name: string | undefined;
  if (sub.eat('CONSTRAINT')) {
    name = sub.name();
    if (name === undefined) return undefined;
  }
  const w = sub.word();
  const out: ParsedConstraint = { kind: 'check', name, columns: [], conflict: false };
  if (w === 'CHECK') {
    sub.at++;
    if (!sub.punct('(')) return undefined;
    const close = sub.close(sub.at);
    if (close < 0 || close !== sub.tokens.length - 1) return undefined;
    out.expr = sub.inside(sub.at, close);
    return out;
  }
  if (w === 'PRIMARY' || w === 'UNIQUE' || w === 'FOREIGN') {
    out.kind = w === 'PRIMARY' ? 'primary' : w === 'UNIQUE' ? 'unique' : 'foreign';
    sub.at += w === 'UNIQUE' ? 1 : 2;
    if (!sub.punct('(')) return undefined;
    const close = sub.close(sub.at);
    if (close < 0) return undefined;
    out.columns = sub.items(sub.at, close).map(([f]) => unquoteName(sub.text(f)));
    sub.at = close + 1;
    if (w === 'FOREIGN') {
      if (!sub.eat('REFERENCES')) return undefined;
      out.ref = reference(sub);
      return out.ref && sub.done ? out : undefined;
    }
    if (conflict(sub)) out.conflict = true;
    return sub.done ? out : undefined;
  }
  return undefined;
}

/** The parts of a CREATE TABLE statement; undefined for text that is not one (or is not read completely). */
export function parseCreateTable(sql: string): ParsedTable | undefined {
  const c = new Cursor(sql, significant(sql));
  if (!c.eat('CREATE')) return undefined;
  if (!c.eat('TEMP')) c.eat('TEMPORARY');
  if (!c.eat('TABLE')) return undefined;
  if (c.eat('IF')) {
    if (!c.eat('NOT') || !c.eat('EXISTS')) return undefined;
  }
  if (c.name() === undefined) return undefined;
  if (c.punct('.')) {
    c.at++;
    if (c.name() === undefined) return undefined;
  }
  if (!c.punct('(')) return undefined;
  const open = c.at;
  const close = c.close(open);
  if (close < 0) return undefined;
  const out: ParsedTable = { columns: [], constraints: [], withoutRowid: false, strict: false };
  for (const [from, to] of c.items(open, close)) {
    const first = c.word(from);
    if (first === 'CONSTRAINT' || first === 'PRIMARY' || first === 'UNIQUE' || first === 'CHECK' || first === 'FOREIGN') {
      const constraint = tableConstraint(sql, c, from, to);
      if (!constraint) return undefined;
      out.constraints.push(constraint);
    } else {
      const col = column(sql, c, from, to);
      if (!col) return undefined;
      out.columns.push(col);
    }
  }
  c.at = close + 1;
  while (!c.done) {
    if (c.eat('WITHOUT') && c.eat('ROWID')) out.withoutRowid = true;
    else if (c.eat('STRICT')) out.strict = true;
    else if (c.punct(',')) c.at++;
    else return undefined;
  }
  return out;
}

export interface ParsedIndexColumn {
  /** The column; undefined for an expression. */
  name?: string;
  expr?: string;
  collation?: string;
  desc: boolean;
}

export interface ParsedIndex {
  unique: boolean;
  columns: ParsedIndexColumn[];
  where?: string;
}

/** The parts of a CREATE INDEX statement. */
export function parseCreateIndex(sql: string): ParsedIndex | undefined {
  const c = new Cursor(sql, significant(sql));
  if (!c.eat('CREATE')) return undefined;
  const unique = c.eat('UNIQUE');
  if (!c.eat('INDEX')) return undefined;
  if (c.eat('IF')) {
    if (!c.eat('NOT') || !c.eat('EXISTS')) return undefined;
  }
  if (c.name() === undefined) return undefined;
  if (c.punct('.')) {
    c.at++;
    if (c.name() === undefined) return undefined;
  }
  if (!c.eat('ON') || c.name() === undefined || !c.punct('(')) return undefined;
  const open = c.at;
  const close = c.close(open);
  if (close < 0) return undefined;
  const out: ParsedIndex = { unique, columns: [] };
  for (const [from, to] of c.items(open, close)) {
    const sub = new Cursor(sql, c.tokens.slice(from, to));
    const col: ParsedIndexColumn = { desc: false };
    const simple = sub.isName();
    let rest = 1;
    if (simple) col.name = unquoteName(sub.text(0));
    // `a`, `a COLLATE x DESC`: a name and then only modifiers; anything else is an expression
    let plain = simple;
    while (plain && rest < sub.tokens.length) {
      if (sub.word(rest) === 'COLLATE' && sub.isName(rest + 1)) {
        col.collation = unquoteName(sub.text(rest + 1));
        rest += 2;
      } else if (sub.word(rest) === 'ASC' || sub.word(rest) === 'DESC') {
        col.desc = sub.word(rest) === 'DESC';
        rest++;
      } else plain = false;
    }
    if (!plain) {
      col.name = undefined;
      col.collation = undefined;
      col.desc = false;
      col.expr = sql.slice(c.tokens[from].start, c.tokens[to - 1].end);
    }
    out.columns.push(col);
  }
  c.at = close + 1;
  if (c.eat('WHERE')) {
    if (c.done) return undefined;
    out.where = sql.slice(c.tokens[c.at].start).replace(/;\s*$/, '').trim();
  } else if (!c.done) return undefined;
  return out;
}

export interface ParsedTrigger {
  timing: 'BEFORE' | 'AFTER' | 'INSTEAD OF';
  event: 'INSERT' | 'UPDATE' | 'DELETE';
  /** UPDATE OF these columns. */
  columns: string[];
}

/** When a trigger fires, from its CREATE TRIGGER statement. */
export function parseCreateTrigger(sql: string): ParsedTrigger | undefined {
  const c = new Cursor(sql, significant(sql));
  if (!c.eat('CREATE')) return undefined;
  if (!c.eat('TEMP')) c.eat('TEMPORARY');
  if (!c.eat('TRIGGER')) return undefined;
  if (c.eat('IF')) {
    if (!c.eat('NOT') || !c.eat('EXISTS')) return undefined;
  }
  if (c.name() === undefined) return undefined;
  if (c.punct('.')) {
    c.at++;
    if (c.name() === undefined) return undefined;
  }
  let timing: ParsedTrigger['timing'] = 'BEFORE';
  if (c.eat('BEFORE')) timing = 'BEFORE';
  else if (c.eat('AFTER')) timing = 'AFTER';
  else if (c.eat('INSTEAD')) {
    if (!c.eat('OF')) return undefined;
    timing = 'INSTEAD OF';
  }
  const event = c.word();
  if (event !== 'INSERT' && event !== 'UPDATE' && event !== 'DELETE') return undefined;
  c.at++;
  const columns: string[] = [];
  if (event === 'UPDATE' && c.eat('OF')) {
    for (;;) {
      const name = c.name();
      if (name === undefined) return undefined;
      columns.push(name);
      if (!c.punct(',')) break;
      c.at++;
    }
  }
  return { timing, event, columns };
}

/** `AFTER UPDATE OF qty`: when a trigger fires, in words. */
export function triggerSummary(sql: string): string {
  const parsed = parseCreateTrigger(sql);
  if (!parsed) return 'TRIGGER';
  return `${parsed.timing} ${parsed.event}${parsed.columns.length > 0 ? ` OF ${parsed.columns.join(', ')}` : ''}`;
}
