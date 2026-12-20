import { tr } from '../shared/translate.ts';
// What PostgreSQL's catalogs say about a table, a view, a routine or a trigger, put into the shapes the scripts and the table
// designer use (src/ddl/model.ts). The queries take what they need from the catalogs themselves (`pg_get_expr`,
// `pg_get_constraintdef`, `pg_get_indexdef`, ...): PostgreSQL has no `pg_get_tabledef`, so the table is put together here.
import type { CheckDef, ColumnDef, DefinitionInfo, DefinitionKind, ForeignKeyDef, IndexDef, KeyDef, OtherDef, RefAction, TableDef } from '../ddl/model.ts';
import { emptyTable, unwrapParens } from '../ddl/model.ts';
import type { TriggerInfo } from './protocol.ts';
import { quotePg } from './sql.ts';

/** Runs a statement and gives the rows back as arrays of text (null for NULL); the connection's own queue orders the calls. */
export type PgRun = (text: string, values?: unknown[]) => Promise<(string | null)[][]>;

const US = '\u001f';

const RELATION = `
  SELECT c.relkind, c.relpersistence, c.relispartition,
         CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END,
         obj_description(c.oid, 'pg_class'),
         array_to_string(c.reloptions, ', '),
         (SELECT string_agg(quote_ident(pn.nspname) || '.' || quote_ident(pc.relname), ', ' ORDER BY i.inhseqno)
            FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace
            WHERE i.inhrelid = c.oid AND NOT c.relispartition),
         c.reltablespace <> 0
  FROM pg_class c WHERE c.oid = $1::regclass`;

const COLUMNS = `
  SELECT a.attnum, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
         pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated,
         CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
              THEN (SELECT quote_ident(n.nspname) || '.' || quote_ident(co.collname) FROM pg_collation co JOIN pg_namespace n ON n.oid = co.collnamespace WHERE co.oid = a.attcollation) END,
         col_description(a.attrelid, a.attnum),
         sq.seqstart, sq.seqincrement, sq.seqmin, sq.seqmax, sq.seqcache, sq.seqcycle,
         EXISTS (SELECT 1 FROM pg_depend dp JOIN pg_class sc ON sc.oid = dp.objid AND sc.relkind = 'S'
                 WHERE dp.refobjid = a.attrelid AND dp.refobjsubid = a.attnum AND dp.deptype = 'a')
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  LEFT JOIN LATERAL (
    SELECT s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
    FROM pg_depend dp JOIN pg_sequence s ON s.seqrelid = dp.objid
    WHERE dp.refobjid = a.attrelid AND dp.refobjsubid = a.attnum AND dp.deptype = 'i' AND dp.classid = 'pg_class'::regclass
    LIMIT 1) sq ON a.attidentity <> ''
  WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`;

// The column lists come joined by a unit separator, in the order the key has them.
const CONSTRAINTS = `
  SELECT c.conname, c.contype, pg_get_constraintdef(c.oid, true), c.condeferrable, c.condeferred, c.convalidated,
         c.confupdtype, c.confdeltype, c.confmatchtype,
         (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum),
         fns.nspname, fcl.relname,
         (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum),
         pg_get_expr(c.conbin, c.conrelid), c.connoinherit
  FROM pg_constraint c
  LEFT JOIN pg_class fcl ON fcl.oid = c.confrelid
  LEFT JOIN pg_namespace fns ON fns.oid = fcl.relnamespace
  WHERE c.conrelid = $1::regclass AND c.contype IN ('p', 'u', 'c', 'f', 'x')
  ORDER BY c.contype, c.conname`;

// The indexes that are not there because of a constraint (those are part of it).
const INDEXES = `
  SELECT ic.relname, i.indisunique, am.amname, pg_get_indexdef(i.indexrelid), i.indisvalid, i.indkey::text, i.indoption::text, i.indnkeyatts,
         pg_get_expr(i.indpred, i.indrelid)
  FROM pg_index i
  JOIN pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_am am ON am.oid = ic.relam
  WHERE i.indrelid = $1::regclass
    AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p', 'u', 'x'))
  ORDER BY ic.relname`;

const TRIGGERS = `
  SELECT t.tgname, c.relname, t.oid::text, t.tgenabled <> 'D', t.tgtype::int
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND NOT t.tgisinternal
  ORDER BY c.relname, t.tgname`;

const ACTIONS: Record<string, RefAction> = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' };
const TYPE_MAX: Record<string, string> = { smallint: '32767', integer: '2147483647', bigint: '9223372036854775807' };

/** Text with the quoting and the spacing taken out: what two spellings of the same definition have in common. */
const plain = (text: string): string => text.replace(/["\s]/g, '').toLowerCase();

const flag = (value: string | null): boolean => value === 't';

export async function pgTableDefinition(run: PgRun, schema: string, object: string): Promise<TableDef> {
  const rel = `${quotePg(schema)}.${quotePg(object)}`;
  const [relation, columns, constraints, indexes] = await Promise.all([run(RELATION, [rel]), run(COLUMNS, [rel]), run(CONSTRAINTS, [rel]), run(INDEXES, [rel])]);
  const table = emptyTable(schema, object);
  const [, persistence, , partitionBy, comment, options, parents, tablespace] = relation[0] ?? [];
  if (persistence === 'u') table.unlogged = true;
  if (partitionBy) table.partitionBy = partitionBy;
  if (comment) table.comment = comment;
  if (options) table.notes.push(tr('Storage options ({0}) are not included.', options));
  if (parents) table.notes.push(tr('It inherits from {0}; that is not included.', parents));
  if (flag(tablespace ?? null)) table.notes.push(tr('Its tablespace is not included.'));

  const names = new Map<number, string>();
  for (const r of columns) {
    const [attnum, name, type, notnull, expr, identity, generated, collation, columnComment, start, increment, min, max, cache, cycle, ownsSequence] = r as string[];
    names.set(Number(attnum), name);
    const column: ColumnDef = { name, type, nullable: !flag(notnull) };
    if (identity) {
      column.identity = { mode: identity === 'a' ? 'always' : 'by default', start, increment };
      const top = TYPE_MAX[type];
      if (min !== '1') column.identity.min = min;
      if (top === undefined || max !== top) column.identity.max = max;
      if (cache !== '1') column.identity.cache = cache;
      if (flag(cycle)) column.identity.cycle = true;
    } else if (generated) {
      column.generated = { expr: unwrapParens(expr ?? ''), stored: generated === 's' };
    } else if (expr !== null) {
      column.default = expr;
      if (flag(ownsSequence) && /^nextval\(/.test(expr) && TYPE_MAX[type] !== undefined) column.serial = true;
    }
    if (collation) column.collation = collation;
    if (columnComment) column.comment = columnComment;
    table.columns.push(column);
  }

  for (const r of constraints) {
    const [name, kind, definition, deferrable, deferred, validated, updateAction, deleteAction, match, cols, refSchema, refTable, refCols, checkExpr, noInherit] = r as string[];
    const list = cols ? cols.split(US) : [];
    if (kind === 'p' || kind === 'u') {
      const expected = `${kind === 'p' ? 'PRIMARY KEY' : 'UNIQUE'} (${list.join(', ')})`;
      if (flag(deferrable) || plain(definition) !== plain(expected)) table.others.push({ name, definition });
      else {
        const key: KeyDef = { name, columns: list.map((column) => ({ name: column })) };
        if (kind === 'p') table.primaryKey = key;
        else table.uniques.push(key);
      }
    } else if (kind === 'c') {
      if (flag(noInherit)) table.others.push({ name, definition });
      else table.checks.push({ name, expr: unwrapParens(checkExpr), ...(flag(validated) ? {} : { unchecked: true }) } satisfies CheckDef);
    } else if (kind === 'f') {
      if (match !== 's') table.others.push({ name, definition });
      else {
        const key: ForeignKeyDef = {
          name,
          columns: list,
          refSchema,
          refTable,
          refColumns: refCols ? refCols.split(US) : [],
          onDelete: ACTIONS[deleteAction] ?? 'no action',
          onUpdate: ACTIONS[updateAction] ?? 'no action',
        };
        if (!flag(validated)) key.unchecked = true;
        if (flag(deferrable)) key.deferrable = flag(deferred) ? 'deferred' : 'immediate';
        table.foreignKeys.push(key);
      }
    } else table.others.push({ name, definition } satisfies OtherDef);
  }

  for (const r of indexes) {
    const [name, unique, method, definition, valid, keys, options2, keyCount, predicate] = r as string[];
    const index: IndexDef = { name, unique: flag(unique), columns: [], include: [] };
    if (method !== 'btree') index.method = method;
    const attnums = keys.split(' ').map(Number);
    const bits = options2.split(' ').map(Number);
    const count = Number(keyCount);
    const known = attnums.every((attnum) => names.has(attnum));
    if (known) {
      index.columns = attnums.slice(0, count).map((attnum, i) => ({ name: names.get(attnum)!, ...((bits[i] & 1) !== 0 ? { desc: true } : {}) }));
      index.include = attnums.slice(count).map((attnum) => names.get(attnum)!);
      if (predicate) index.where = predicate;
    }
    // What the server writes for an index like this one, if this model were all there is to it: when it differs, something is
    // in there the model cannot say (an expression, an operator class, nulls first on an ascending key), and only the server's text is right.
    const key = index.columns.map((c) => `${c.name}${c.desc ? ' DESC' : ''}`).join(', ');
    const rebuilt = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${schema}.${object} USING ${method} (${key})${index.include.length > 0 ? ` INCLUDE (${index.include.join(', ')})` : ''}${index.where ? ` WHERE ${index.where}` : ''}`;
    if (!known || !flag(valid) || plain(rebuilt) !== plain(definition)) {
      table.indexes.push({ name, unique: flag(unique), columns: [], include: [], raw: definition });
      if (!flag(valid)) table.notes.push(tr('Index {0} is not valid (a failed CREATE INDEX CONCURRENTLY).', name));
    } else table.indexes.push(index);
  }
  return table;
}

const KINDS_OF_RELATION = new Set<DefinitionKind>(['view', 'matview']);

export async function pgDefinition(run: PgRun, schema: string, name: string, kind: DefinitionKind, id: string | undefined): Promise<DefinitionInfo> {
  if (KINDS_OF_RELATION.has(kind)) {
    const rows = await run(`SELECT pg_get_viewdef(c.oid, true), array_to_string(c.reloptions, chr(31)), c.relispopulated FROM pg_class c WHERE c.oid = $1::regclass`, [`${quotePg(schema)}.${quotePg(name)}`]);
    const [text, options, populated] = rows[0] ?? [];
    return { text: text ?? null, options: options ? options.split(US) : [], populated: flag(populated ?? null) };
  }
  if (kind === 'aggregate') return { text: null, note: tr('Aggregates cannot be scripted yet.') };
  const oid = id ?? (await run(`SELECT p.oid::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`, [schema, name])).map((r) => r[0] as string)[0];
  if (oid === undefined) throw new Error(tr('There is no {0} named {1}.{2}', kind, schema, name));
  const rows = await run(kind === 'trigger' ? 'SELECT pg_get_triggerdef($1::oid, true)' : 'SELECT pg_get_functiondef($1::oid)', [oid]);
  return { text: rows[0]?.[0] ?? null };
}

// tgtype: 1 row level, 2 before, 4 insert, 8 delete, 16 update, 32 truncate, 64 instead of
function triggerSummary(type: number): string {
  const when = (type & 64) !== 0 ? 'INSTEAD OF' : (type & 2) !== 0 ? 'BEFORE' : 'AFTER';
  const events = [(type & 4) !== 0 && 'INSERT', (type & 16) !== 0 && 'UPDATE', (type & 8) !== 0 && 'DELETE', (type & 32) !== 0 && 'TRUNCATE'].filter(Boolean);
  return `${when} ${events.join(' OR ')}`;
}

export async function pgTriggers(run: PgRun, schema: string): Promise<TriggerInfo[]> {
  const rows = await run(TRIGGERS, [schema]);
  return rows.map((r): TriggerInfo => ({ name: r[0] as string, table: r[1] as string, id: r[2] as string, enabled: flag(r[3]), summary: triggerSummary(Number(r[4])) }));
}
