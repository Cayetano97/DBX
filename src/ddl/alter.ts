import { tr } from '../shared/translate.ts';
// From the table as it is in the database and the table as the designer has edited it, to the statements that turn the first
// into the second. Every element the person can edit carries the name it has in the database (`origin`), which is how a
// rename is told from a drop and an add; whatever has no origin is new. The statements are written for what each engine allows
// (PostgreSQL does most things in place; SQL Server wants the indexes and constraints on a column out of the way before its type
// changes, and has no ALTER for identity; MySQL restates a column to change it; Oracle modifies only what changes; SQLite can do
// little in place, so it makes the table again). Pure: no VS Code.
import { commentLine, dialectInfo } from '../sql/dialect.ts';
import type { Dialect } from '../sql/tokenize.ts';
import type { CheckDef, ColumnDef, ForeignKeyDef, IdentityDef, IndexDef, KeyColumn, KeyDef, TableDef } from './model.ts';
import { foldName, mentionsColumn, renameColumnsInExpression } from './design.ts';
import { addCommentSql, addConstraintSql, checkSql, columnSql, createTableList, foreignKeySql, ident, identitySql, indexSql, keySql, literal, qualified } from './script.ts';
import { canBeIdentity, canonicalType, isSerialType, lengthensInPlace, typeChange } from './types.ts';

export interface Step {
  sql: string;
  /** What it does, in words. */
  note: string;
  /** Set when it can lose data, or fail on the data that is there: the person is asked before it runs. */
  risky?: string;
}

export interface Plan {
  steps: Step[];
  /** What is wrong with the table as edited, or what this designer cannot do about it: nothing is applied while there is any. */
  problems: string[];
}

/** The statements as a script, each with what it does above it. */
export function planScript(plan: Plan): string {
  return plan.steps.length === 0 ? '' : `${plan.steps.map((step) => `${commentLine(step.note)}\n${step.sql}`).join('\n\n')}\n`;
}

interface Pair<T> {
  before: T;
  after: T;
}

/** What was kept, what was added and what is gone, by the name each element has in the database. */
function matchUp<T extends { name: string; origin?: string }>(before: readonly T[], after: readonly T[]): { kept: Pair<T>[]; added: T[]; removed: T[] } {
  const byName = new Map(before.map((item) => [item.name, item]));
  const used = new Set<T>();
  const kept: Pair<T>[] = [];
  const added: T[] = [];
  for (const item of after) {
    const was = item.origin === undefined ? undefined : byName.get(item.origin);
    if (was && !used.has(was)) {
      used.add(was);
      kept.push({ before: was, after: item });
    } else added.push(item);
  }
  return { kept, added, removed: before.filter((item) => !used.has(item)) };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// ---- checking the table as edited ------------------------------------------------------------------------------------------------

export function validate(table: TableDef, dialect: Dialect): string[] {
  const problems: string[] = [];
  const fold = (name: string): string => foldName(dialect, name);
  if (table.name.trim() === '') problems.push(tr('The table needs a name.'));
  if (table.columns.length === 0) problems.push(tr('The table needs at least one column.'));

  const names = new Set<string>();
  let identities = 0;
  for (const column of table.columns) {
    const label = column.name.trim() === '' ? tr('A column') : tr('Column "{0}"', column.name);
    if (column.name.trim() === '') problems.push(tr('A column has no name.'));
    else if (names.has(fold(column.name))) problems.push(tr('There are two columns called "{0}".', column.name));
    names.add(fold(column.name));
    if (!column.generated && column.type.trim() === '') problems.push(tr('{0} has no type.', label));
    if (column.generated && column.generated.expr.trim() === '') problems.push(tr('{0} is computed and has no expression.', label));
    if (column.identity) {
      identities++;
      if (column.generated) problems.push(tr('{0} cannot be both computed and an identity.', label));
      else if (!canBeIdentity(dialect, column.type)) problems.push(tr('{0} is an identity, which needs {1}.', label, dialect === 'sqlite' ? tr('the type INTEGER') : tr('a whole-number type')));
      if (column.default !== undefined) problems.push(tr('{0} is an identity, so it cannot have a default.', label));
      if (column.nullable && dialect !== 'sqlite') problems.push(tr('{0} is an identity, so it cannot be NULL.', label));
    }
    if (column.generated && column.default !== undefined) problems.push(tr('{0} is computed, so it cannot have a default.', label));
    if (dialect === 'sqlite' && column.comment) problems.push(tr('{0} has a comment, and SQLite keeps none.', label));
  }
  if (dialect === 'sqlite' && table.comment) problems.push(tr('SQLite keeps no comment on a table.'));
  if (dialect === 'mssql' && identities > 1) problems.push(tr('SQL Server allows one identity column per table.'));
  if (dialect === 'mysql' && identities > 1) problems.push(tr('MySQL allows one AUTO_INCREMENT column per table.'));
  if (dialect === 'oracle' && identities > 1) problems.push(tr('Oracle allows one identity column per table.'));

  const has = (name: string): boolean => names.has(fold(name));
  const columnsExist = (what: string, list: readonly string[]): void => {
    for (const name of list) if (!has(name)) problems.push(tr('{0} uses the column "{1}", which the table does not have.', what, name));
  };
  const taken = new Map<string, string>();
  const named = (kind: string, item: { name: string }): void => {
    if (item.name.trim() === '') return void problems.push(tr('A {0} has no name.', tr(kind)));
    const key = fold(item.name);
    if (taken.has(key)) problems.push(tr('The name "{0}" is used by a {1} and by a {2}.', item.name, tr(taken.get(key)!), tr(kind)));
    taken.set(key, kind);
  };

  if (table.primaryKey) {
    // (a MySQL primary key is always called PRIMARY)
    if (dialect !== 'mysql') named('primary key', table.primaryKey);
    if (table.primaryKey.columns.length === 0) problems.push(tr('The primary key has no columns.'));
    columnsExist(tr('The primary key'), table.primaryKey.columns.map((c) => c.name));
    if (new Set(table.primaryKey.columns.map((c) => fold(c.name))).size !== table.primaryKey.columns.length) problems.push(tr('The primary key names a column twice.'));
    if (dialect === 'mssql') for (const key of table.primaryKey.columns) if (table.columns.find((c) => fold(c.name) === fold(key.name))?.nullable) problems.push(tr('The column "{0}" is in the primary key, so it cannot be NULL.', key.name));
  }
  const identityColumn = table.columns.find((c) => c.identity);
  if (identityColumn && dialect === 'sqlite' && !(table.primaryKey?.columns.length === 1 && fold(table.primaryKey.columns[0].name) === fold(identityColumn.name))) {
    problems.push(tr('Column "{0}" is an identity, which in SQLite means it is the whole primary key.', identityColumn.name));
  }
  if (identityColumn && dialect === 'mysql') {
    const first = (columns: readonly KeyColumn[]): boolean => columns.length > 0 && fold(columns[0].name) === fold(identityColumn.name);
    if (!(table.primaryKey && first(table.primaryKey.columns)) && !table.uniques.some((k) => first(k.columns)) && !table.indexes.some((i) => first(i.columns))) {
      problems.push(tr('Column "{0}" is AUTO_INCREMENT, so it has to be the first column of a key or an index.', identityColumn.name));
    }
  }
  for (const key of table.uniques) {
    named('unique constraint', key);
    if (key.columns.length === 0) problems.push(tr('The unique constraint "{0}" has no columns.', key.name));
    columnsExist(tr('The unique constraint "{0}"', key.name), key.columns.map((c) => c.name));
  }
  for (const check of table.checks) {
    named('check', check);
    if (check.expr.trim() === '') problems.push(tr('The check "{0}" has no condition.', check.name));
  }
  for (const key of table.foreignKeys) {
    named('foreign key', key);
    if (key.columns.length === 0) problems.push(tr('The foreign key "{0}" has no columns.', key.name));
    columnsExist(tr('The foreign key "{0}"', key.name), key.columns);
    if (key.refTable.trim() === '') problems.push(tr('The foreign key "{0}" does not say which table it points to.', key.name));
    else if (key.refColumns.length !== key.columns.length) problems.push(tr('The foreign key "{0}" has {1} column(s) and points to {2}.', key.name, key.columns.length, key.refColumns.length));
    if (dialect === 'oracle' && key.onUpdate !== 'no action') problems.push(tr('Oracle has no ON UPDATE for the foreign key "{0}".', key.name));
    if (dialect === 'oracle' && (key.onDelete === 'restrict' || key.onDelete === 'set default')) problems.push(tr('Oracle\'s foreign key "{0}" can only be NO ACTION, CASCADE or SET NULL on delete.', key.name));
    if (dialect === 'mysql' && (key.onDelete === 'set default' || key.onUpdate === 'set default')) problems.push(tr('MySQL does not accept SET DEFAULT in the foreign key "{0}".', key.name));
  }
  for (const other of table.others) named('constraint', other);
  const indexNames = new Set<string>();
  for (const index of table.indexes) {
    if (index.name.trim() === '') problems.push(tr('An index has no name.'));
    else if (indexNames.has(fold(index.name))) problems.push(tr('There are two indexes called "{0}".', index.name));
    indexNames.add(fold(index.name));
    if (index.raw !== undefined) continue;
    if (index.columns.length === 0) problems.push(tr('The index "{0}" has no columns.', index.name));
    columnsExist(tr('The index "{0}"', index.name), [...index.columns.map((c) => c.name), ...index.include]);
    if (index.include.length > 0 && dialect !== 'pg' && dialect !== 'mssql') problems.push(tr('The index "{0}" has included columns, which {1} does not have.', index.name, dialectInfo(dialect).label));
    if (index.where !== undefined && (dialect === 'mysql' || dialect === 'oracle')) problems.push(tr('The index "{0}" has a filter, which {1} does not have.', index.name, dialectInfo(dialect).label));
  }
  return problems;
}

// ---- the plan ----------------------------------------------------------------------------------------------------------------------

class Planner {
  readonly steps: Step[] = [];
  readonly problems: string[] = [];
  private readonly o: TableDef;
  private readonly c: TableDef;
  private readonly d: Dialect;
  private readonly pg: boolean;
  private readonly mssql: boolean;
  /** The columns as they were named, and as they are now. */
  private readonly renamed = new Map<string, string>();
  private readonly columns: { kept: Pair<ColumnDef>[]; added: ColumnDef[]; removed: ColumnDef[] };
  private readonly oldRel: string;
  private newRel = '';
  /** SQL Server: columns whose type changes so that everything on them has to be taken off first, and whose nullability gets stricter. */
  private readonly retyped = new Set<string>();
  private readonly stricter = new Set<string>();

  constructor(original: TableDef, current: TableDef, dialect: Dialect) {
    this.o = original;
    this.c = current;
    this.d = dialect;
    this.pg = dialect === 'pg';
    this.mssql = dialect === 'mssql';
    this.oldRel = qualified(dialect, original.schema, original.name);
    this.newRel = qualified(dialect, current.schema, current.name);
    this.columns = matchUp(original.columns, current.columns);
    for (const { before, after } of this.columns.kept) if (before.name !== after.name) this.renamed.set(before.name, after.name);
  }

  private add(sql: string, note: string, risky?: string): void {
    this.steps.push(risky === undefined ? { sql, note } : { sql, note, risky });
  }

  /** An expression with the columns it says by their old names said by their new ones. */
  private rewrite(expr: string): string {
    return renameColumnsInExpression(expr, this.renamed, this.d);
  }

  /** Whether an expression says a column that is renamed. */
  private mentionsRenamed(expr: string): boolean {
    return [...this.renamed.keys()].some((old) => mentionsColumn(expr, old));
  }

  /** The name a column of the original has now. */
  private now = (name: string): string => this.renamed.get(name) ?? name;
  private nowAll = (names: readonly string[]): string[] => names.map(this.now);

  private sameKeyColumns(a: readonly KeyColumn[], b: readonly KeyColumn[]): boolean {
    return a.length === b.length && a.every((column, i) => this.now(column.name) === b[i].name && Boolean(column.desc) === Boolean(b[i].desc));
  }

  private selfReference = (key: ForeignKeyDef): boolean => key.refSchema === this.o.schema && key.refTable === this.o.name;

  private sameKey = (a: KeyDef, b: KeyDef): boolean => this.sameKeyColumns(a.columns, b.columns) && Boolean(a.clustered) === Boolean(b.clustered);
  /** The text of a check is the same if it is the one there was, or the one there was with the renamed columns said by their new names. */
  private sameCheck = (a: CheckDef, b: CheckDef): boolean => Boolean(a.unchecked) === Boolean(b.unchecked) && (b.expr.trim() === a.expr.trim() || b.expr.trim() === this.rewrite(a.expr).trim());

  private sameForeignKey(a: ForeignKeyDef, b: ForeignKeyDef): boolean {
    const self = this.selfReference(a);
    const refTable = self ? b.refTable === this.c.name || b.refTable === this.o.name : a.refTable === b.refTable;
    const refColumns = self ? this.nowAll(a.refColumns) : a.refColumns;
    return (
      same(this.nowAll(a.columns), b.columns) && a.refSchema === b.refSchema && refTable && same(refColumns, b.refColumns) &&
      a.onDelete === b.onDelete && a.onUpdate === b.onUpdate && a.deferrable === b.deferrable && Boolean(a.unchecked) === Boolean(b.unchecked)
    );
  }

  private sameIndex(a: IndexDef, b: IndexDef): boolean {
    if (a.raw !== undefined || b.raw !== undefined) return a.raw === b.raw;
    return (
      a.unique === b.unique && Boolean(a.clustered) === Boolean(b.clustered) && (a.method ?? 'btree') === (b.method ?? 'btree') && this.sameKeyColumns(a.columns, b.columns) &&
      same(this.nowAll(a.include), b.include) && ((a.where ?? '') === (b.where ?? '') || this.rewrite(a.where ?? '') === (b.where ?? ''))
    );
  }

  /** MySQL and SQLite count rows by a flag on the column: its start and step are not the column's to say. */
  private sameIdentity = (a: IdentityDef | undefined, b: IdentityDef | undefined): boolean => (this.d === 'mysql' || this.d === 'sqlite' ? Boolean(a) === Boolean(b) : same(a, b));

  /** Whether the engine can give a constraint another name without making it again. */
  private get renamesConstraints(): boolean {
    return this.d === 'pg' || this.mssql || this.d === 'oracle';
  }

  run(): void {
    const { o, c } = this;
    if (o.schema !== c.schema) this.problems.push(tr('Moving a table to another schema is not supported here.'));
    if (this.d === 'sqlite') {
      this.sqlite();
      return;
    }
    this.analyseColumns();

    // What is out of date: dropped now, and made again (if it still exists) after the columns have changed.
    const pk = o.primaryKey && c.primaryKey ? { before: o.primaryKey, after: c.primaryKey } : undefined;
    const uniques = matchUp(o.uniques, c.uniques);
    const checks = matchUp(o.checks, c.checks);
    const foreignKeys = matchUp(o.foreignKeys, c.foreignKeys);
    const indexes = matchUp(o.indexes, c.indexes);
    const others = matchUp(o.others, c.others);

    const dropKeys: KeyDef[] = [];
    const addKeys: { kind: 'PRIMARY KEY' | 'UNIQUE'; key: KeyDef }[] = [];
    const renameKeys: Pair<KeyDef>[] = [];
    const dropChecks: CheckDef[] = [];
    const addChecks: CheckDef[] = [];
    const renameChecks: Pair<CheckDef>[] = [];
    const dropForeign: ForeignKeyDef[] = [];
    const addForeign: ForeignKeyDef[] = [];
    const renameForeign: Pair<ForeignKeyDef>[] = [];
    const dropIndexes: IndexDef[] = [];
    const addIndexes: IndexDef[] = [];
    const renameIndexes: Pair<IndexDef>[] = [];

    const keyTouched = (key: KeyDef): boolean => key.columns.some((column) => this.retyped.has(column.name) || this.stricter.has(column.name));
    const indexTouched = (index: IndexDef): boolean => [...index.columns.map((column) => column.name), ...index.include].some((name) => this.retyped.has(name) || this.stricter.has(name));
    const foreignTouched = (key: ForeignKeyDef): boolean => key.columns.some((name) => this.retyped.has(name)) || (this.selfReference(key) && key.refColumns.some((name) => this.retyped.has(name)));
    const checkTouched = (check: CheckDef): boolean => [...this.retyped].some((name) => mentionsColumn(check.expr, name));

    const keyDiff = (kind: 'PRIMARY KEY' | 'UNIQUE', before: KeyDef, after: KeyDef): void => {
      if (!this.sameKey(before, after) || (this.mssql && keyTouched(before))) {
        dropKeys.push(before);
        addKeys.push({ kind, key: after });
      } else if (before.name !== after.name) {
        // a MySQL primary key has one name; a unique key is an index, and an index is renamed
        if (this.d === 'mysql' && kind === 'PRIMARY KEY') return;
        renameKeys.push({ before, after });
      }
    };
    if (pk) keyDiff('PRIMARY KEY', pk.before, pk.after);
    else {
      if (o.primaryKey) dropKeys.push(o.primaryKey);
      if (c.primaryKey) addKeys.push({ kind: 'PRIMARY KEY', key: c.primaryKey });
    }
    for (const pair of uniques.kept) keyDiff('UNIQUE', pair.before, pair.after);
    dropKeys.push(...uniques.removed);
    addKeys.push(...uniques.added.map((key) => ({ kind: 'UNIQUE' as const, key })));

    for (const { before, after } of checks.kept) {
      if (!this.sameCheck(before, after)) {
        dropChecks.push(before);
        addChecks.push(after);
      } else if (this.mssql && (this.mentionsRenamed(before.expr) || checkTouched(before))) {
        // SQL Server will not rename a column a check is on, nor change the type of one: the check goes, and comes back saying the new name
        dropChecks.push(before);
        addChecks.push({ ...after, expr: this.rewrite(before.expr) });
      } else if (before.name !== after.name) {
        if (this.renamesConstraints) renameChecks.push({ before, after });
        else {
          dropChecks.push(before);
          addChecks.push(after);
        }
      }
    }
    dropChecks.push(...checks.removed);
    addChecks.push(...checks.added);

    for (const { before, after } of foreignKeys.kept) {
      if (!this.sameForeignKey(before, after) || (this.mssql && foreignTouched(before))) {
        dropForeign.push(before);
        addForeign.push(after);
      } else if (before.name !== after.name) {
        if (this.renamesConstraints) renameForeign.push({ before, after });
        else {
          dropForeign.push(before);
          addForeign.push(after);
        }
      }
    }
    dropForeign.push(...foreignKeys.removed);
    addForeign.push(...foreignKeys.added);

    for (const { before, after } of indexes.kept) {
      const unchanged = this.sameIndex(before, after);
      // SQL Server will not rename a column the filter of an index says: the index goes and comes back
      const filterMoves = this.mssql && unchanged && before.where !== undefined && this.mentionsRenamed(before.where);
      if (!unchanged || filterMoves || (this.mssql && indexTouched(before))) {
        dropIndexes.push(before);
        addIndexes.push(unchanged && before.where !== undefined ? { ...after, where: this.rewrite(before.where) } : after);
      } else if (before.name !== after.name) renameIndexes.push({ before, after });
    }
    dropIndexes.push(...indexes.removed);
    addIndexes.push(...indexes.added);
    if (others.added.length > 0) this.problems.push(tr('A constraint of that kind cannot be added here.'));
    const dropOthers = others.removed;

    // 1. out of the way: what depends on columns that change or go
    for (const key of dropForeign) this.dropConstraint('foreign', key.name, tr('Drop the foreign key {0}', key.name));
    for (const check of dropChecks) this.dropConstraint('check', check.name, tr('Drop the check {0}', check.name));
    for (const other of dropOthers) this.dropConstraint('other', other.name, tr('Drop the constraint {0}', other.name));
    for (const key of dropKeys) this.dropConstraint(o.primaryKey === key ? 'primary' : 'unique', key.name, o.primaryKey === key ? tr('Drop the primary key {0}', key.name) : tr('Drop the unique constraint {0}', key.name));
    for (const index of dropIndexes) this.dropIndex(index.name);

    // 2. the columns
    this.dropColumns();
    this.renameColumns();
    this.alterColumns();
    this.addColumns();

    // 3. what goes back on them, and what is new
    for (const { before, after } of renameKeys) this.renameKey(before.name, after.name);
    for (const { before, after } of renameChecks) this.renameConstraint(before.name, after.name);
    for (const { before, after } of renameForeign) this.renameConstraint(before.name, after.name);
    // (the table still has the name it had: it is renamed last)
    for (const { kind, key } of addKeys) this.add(addConstraintSql(this.d, this.oldRel, keySql(this.d, kind, key)), kind === 'PRIMARY KEY' ? tr('Add the primary key {0}', key.name) : tr('Add the unique constraint {0}', key.name));
    for (const check of addChecks) this.add(addConstraintSql(this.d, this.oldRel, checkSql(this.d, check), check.unchecked), tr('Add the check {0}', check.name));
    for (const key of addForeign) this.add(addConstraintSql(this.d, this.oldRel, foreignKeySql(this.d, key), key.unchecked), tr('Add the foreign key {0}', key.name));
    for (const { before, after } of renameIndexes) this.renameIndex(before.name, after.name);
    for (const index of addIndexes) this.add(indexSql(this.d, o, index), tr('Create the index {0}', index.name));

    // 4. the table itself, and its comments (under the names they have now)
    if (o.name !== c.name) this.renameTable();
    this.comments();
  }

  // ---- SQLite: a few things in place, the rest by making the table again ------------------------------------------------------------

  /**
   * SQLite can rename a table or a column, add a plain column and create or drop an index in place. Anything else (a type, a default, a
   * constraint, a column that goes) is not a statement it has: the table is made again under another name, the rows are copied over, the
   * old one is dropped and the new one takes its name (https://www.sqlite.org/lang_altertable.html#otheralter).
   */
  private sqlite(): void {
    const { o, c } = this;
    const constraintsMoved =
      !same(o.primaryKey && { c: this.nowAll(o.primaryKey.columns.map((k) => k.name)), d: o.primaryKey.columns.map((k) => Boolean(k.desc)) }, c.primaryKey && { c: c.primaryKey.columns.map((k) => k.name), d: c.primaryKey.columns.map((k) => Boolean(k.desc)) }) ||
      !this.sameList(o.uniques, c.uniques, (a, b) => this.sameKeyColumns(a.columns, b.columns) && a.name === b.name) ||
      !this.sameList(o.checks, c.checks, (a, b) => this.sameCheck(a, b) && a.name === b.name) ||
      !this.sameList(o.foreignKeys, c.foreignKeys, (a, b) => this.sameForeignKey(a, b) && a.name === b.name) ||
      !same(o.others, c.others);
    const columnsChanged = this.columns.removed.length > 0 || this.columns.kept.some(({ before, after }) => this.sqliteColumnChanged(before, after)) || this.columns.added.some((column) => !this.plainSqliteColumn(column));
    // (a renamed column is followed by what says it, in the indexes and constraints; those are written again with the table)
    if (constraintsMoved || columnsChanged) {
      this.rebuild();
      return;
    }
    for (const { before, after } of this.columns.kept) {
      if (before.name !== after.name) this.add(`ALTER TABLE ${this.oldRel} RENAME COLUMN ${ident(this.d, before.name)} TO ${ident(this.d, after.name)};`, tr('Rename the column {0} to {1}', before.name, after.name));
    }
    const indexes = matchUp(o.indexes, c.indexes);
    const gone = [...indexes.removed];
    const made = [...indexes.added];
    for (const { before, after } of indexes.kept) {
      if (!this.sameIndex(before, after) || before.name !== after.name) {
        gone.push(before);
        made.push(after.where !== undefined && this.sameIndex(before, after) ? { ...after, where: this.rewrite(after.where) } : after);
      }
    }
    for (const index of gone) this.dropIndex(index.name);
    for (const column of this.columns.added) this.add(`ALTER TABLE ${this.oldRel} ADD COLUMN ${columnSql(this.d, column)};`, tr('Add the column {0}', column.name));
    for (const index of made) this.add(indexSql(this.d, o, index), tr('Create the index {0}', index.name));
    if (o.name !== c.name) this.renameTable();
  }

  private sameList<T>(a: readonly T[], b: readonly T[], equal: (x: T, y: T) => boolean): boolean {
    return a.length === b.length && a.every((item, i) => equal(item, b[i]));
  }

  /** Whether something about a column, other than its name, is different. */
  private sqliteColumnChanged(before: ColumnDef, after: ColumnDef): boolean {
    return (
      canonicalType(this.d, before.type) !== canonicalType(this.d, after.type) || before.nullable !== after.nullable || (before.default ?? '') !== (after.default ?? '') ||
      (before.collation ?? '') !== (after.collation ?? '') || !same(before.generated, after.generated) || Boolean(before.identity) !== Boolean(after.identity)
    );
  }

  /** A column ADD COLUMN can add: no key, no stored computation, and a NOT NULL one has a default to fill the rows with. */
  private plainSqliteColumn(column: ColumnDef): boolean {
    if (column.identity || column.generated?.stored) return false;
    if (!column.nullable && (column.default === undefined || /^\(?\s*(current_(time|date|timestamp))\b/i.test(column.default))) return false;
    return !this.c.primaryKey?.columns.some((k) => k.name === column.name) && !this.c.uniques.some((u) => u.columns.some((k) => k.name === column.name));
  }

  private rebuild(): void {
    const { o, c } = this;
    const stage = { ...c, name: `new_${c.name}` };
    const copied = this.columns.kept.filter(({ after }) => !after.generated);
    const keeps = copied.map(({ after }) => ident(this.d, after.name)).join(', ');
    const from = copied.map(({ before }) => ident(this.d, before.name)).join(', ');
    const stageRel = qualified(this.d, c.schema, stage.name);
    const risks: string[] = [];
    for (const { before, after } of this.columns.kept) {
      if (typeChange(this.d, before.type, after.type) === 'other') risks.push(tr('"{0}" changes from {1} to {2}, and SQLite converts what is stored as it copies it', after.name, before.type, after.type));
      if (before.nullable && !after.nullable) risks.push(tr('"{0}" becomes NOT NULL, which fails if a row has no value there', after.name));
    }
    for (const column of this.columns.added) if (!column.nullable && column.default === undefined && !column.generated && !column.identity) risks.push(tr('"{0}" is new and NOT NULL with no default, which fails if the table has rows', column.name));
    for (const column of this.columns.removed) risks.push(tr('"{0}" is dropped with its data', column.name));
    this.add('PRAGMA defer_foreign_keys = ON;', tr('Let foreign keys be checked when the changes are committed, not while the table is made again'));
    this.add(createTableList(stage, this.d)[0], tr('Make the table again as {0}, as it should be', stage.name));
    if (copied.length > 0) {
      this.add(`INSERT INTO ${stageRel} (${keeps}) SELECT ${from} FROM ${this.oldRel};`, tr('Copy the rows of {0} over', o.name), risks.length > 0 ? `${risks.join('; ')}.` : undefined);
    } else if (risks.length > 0) this.add('SELECT 1;', tr('No column is kept'), `${risks.join('; ')}.`);
    this.add(`DROP TABLE ${this.oldRel};`, tr('Drop the old {0}', o.name), tr('This drops the triggers on {0} with it, and indexes: the indexes are made again below; a trigger is not (open its definition first if it has to be kept).', o.name));
    this.add('PRAGMA legacy_alter_table = ON;', tr('Rename without checking views and triggers that say the table by name'));
    this.add(`ALTER TABLE ${stageRel} RENAME TO ${ident(this.d, c.name)};`, tr('Name the new table {0}', c.name));
    this.add('PRAGMA legacy_alter_table = OFF;', tr('Check renames again'));
    for (const index of c.indexes) this.add(indexSql(this.d, c, index), tr('Create the index {0}', index.name));
  }

  private analyseColumns(): void {
    for (const { before, after } of this.columns.kept) {
      const label = tr('column "{0}"', before.name);
      if (!same(before.generated, after.generated)) this.problems.push(tr('The expression of the {0} cannot be changed here (or the column made computed or not): drop it and add it again.', label));
      if (this.mssql && !this.sameIdentity(before.identity, after.identity)) this.problems.push(tr('SQL Server cannot add or remove IDENTITY on a column that exists: the {0} would have to be added again.', label));
      if (isSerialType(after.type) && canonicalType(this.d, after.type) !== canonicalType(this.d, before.type)) this.problems.push(tr('serial is only for new columns: the {0} cannot become one.', label));
      if (!this.pg && before.name !== after.name) {
        // an expression that is stored with the name in it blocks the rename (a check is taken off and put back, a computed column is not)
        const computed = this.o.columns.find((other) => other.generated && mentionsColumn(other.generated.expr, before.name));
        if (computed) this.problems.push(tr('The {0} cannot be renamed here: the computed column "{1}" is made from it.', label, computed.name));
      }
      if (this.mssql) {
        const inPlace = lengthensInPlace(before.type, after.type) && (before.collation ?? '') === (after.collation ?? '');
        if (this.retypes(before, after) && !inPlace) this.retyped.add(before.name);
        if (before.nullable && !after.nullable) this.stricter.add(before.name);
      }
    }
  }

  /** Whether the column's type, or the collation that goes with it, changes. */
  private retypes(before: ColumnDef, after: ColumnDef): boolean {
    return canonicalType(this.d, before.type) !== canonicalType(this.d, after.type) || (before.collation ?? '') !== (after.collation ?? '');
  }

  private dropConstraint(kind: 'primary' | 'unique' | 'foreign' | 'check' | 'other' | 'default', name: string, note: string): void {
    if (this.d === 'mysql') {
      // MySQL says what is dropped: a key and an index are the same thing there, and a foreign key has a word of its own
      const sql =
        kind === 'primary' ? `ALTER TABLE ${this.oldRel} DROP PRIMARY KEY;` :
        kind === 'unique' ? `ALTER TABLE ${this.oldRel} DROP INDEX ${ident(this.d, name)};` :
        kind === 'foreign' ? `ALTER TABLE ${this.oldRel} DROP FOREIGN KEY ${ident(this.d, name)};` :
        `ALTER TABLE ${this.oldRel} DROP CONSTRAINT ${ident(this.d, name)};`;
      this.add(sql, note);
      return;
    }
    this.add(`ALTER TABLE ${this.oldRel} DROP CONSTRAINT ${ident(this.d, name)};`, note);
  }

  private dropIndex(name: string): void {
    const sql = this.d === 'pg' || this.d === 'oracle' ? `DROP INDEX ${qualified(this.d, this.o.schema, name)};` : this.d === 'sqlite' ? `DROP INDEX ${ident(this.d, name)};` : `DROP INDEX ${ident(this.d, name)} ON ${this.oldRel};`;
    this.add(sql, tr('Drop the index {0}', name));
  }

  private renameConstraint(from: string, to: string): void {
    const sql =
      this.d === 'mssql'
        ? `EXEC sp_rename ${literal(this.d, `${ident(this.d, this.o.schema)}.${ident(this.d, from)}`)}, ${literal(this.d, to)}, N'OBJECT';`
        : `ALTER TABLE ${this.oldRel} RENAME CONSTRAINT ${ident(this.d, from)} TO ${ident(this.d, to)};`;
    this.add(sql, tr('Rename the constraint {0} to {1}', from, to));
  }

  /** A key that is renamed: a unique constraint of MySQL is an index, and an index is what is renamed; the others rename a constraint. */
  private renameKey(from: string, to: string): void {
    if (this.d === 'mysql') this.renameIndex(from, to, tr('Rename the unique constraint {0} to {1}', from, to));
    else this.renameConstraint(from, to);
  }

  private renameIndex(from: string, to: string, note = tr('Rename the index {0} to {1}', from, to)): void {
    const sql =
      this.d === 'mssql'
        ? `EXEC sp_rename ${literal(this.d, `${this.oldRel}.${ident(this.d, from)}`)}, ${literal(this.d, to)}, N'INDEX';`
        : this.d === 'mysql'
          ? `ALTER TABLE ${this.oldRel} RENAME INDEX ${ident(this.d, from)} TO ${ident(this.d, to)};`
          : `ALTER INDEX ${qualified(this.d, this.o.schema, from)} RENAME TO ${ident(this.d, to)};`;
    this.add(sql, note);
  }

  private renameTable(): void {
    this.add(
      this.mssql ? `EXEC sp_rename ${literal(this.d, this.oldRel)}, ${literal(this.d, this.c.name)};` : `ALTER TABLE ${this.oldRel} RENAME TO ${ident(this.d, this.c.name)};`,
      tr('Rename the table {0} to {1}', this.o.name, this.c.name),
    );
  }

  private dropColumns(): void {
    for (const column of this.columns.removed) {
      // SQL Server will not drop a column while its default is there
      if (this.mssql && column.default !== undefined && column.defaultName) this.dropConstraint('default', column.defaultName, tr('Drop the default of {0}', column.name));
      this.add(`ALTER TABLE ${this.oldRel} DROP COLUMN ${ident(this.d, column.name)};`, tr('Drop the column {0}', column.name), tr('Dropping the column "{0}" deletes its data.', column.name));
    }
  }

  private renameColumns(): void {
    for (const { before, after } of this.columns.kept) {
      if (before.name === after.name) continue;
      this.add(
        this.mssql ? `EXEC sp_rename ${literal(this.d, `${this.oldRel}.${ident(this.d, before.name)}`)}, ${literal(this.d, after.name)}, N'COLUMN';` : `ALTER TABLE ${this.oldRel} RENAME COLUMN ${ident(this.d, before.name)} TO ${ident(this.d, after.name)};`,
        tr('Rename the column {0} to {1}', before.name, after.name),
      );
    }
  }

  private alterColumns(): void {
    for (const { before, after } of this.columns.kept) {
      if (this.pg) this.alterPgColumn(before, after);
      else if (this.mssql) this.alterMssqlColumn(before, after);
      else if (this.d === 'mysql') this.alterMysqlColumn(before, after);
      else this.alterOracleColumn(before, after);
    }
  }

  private typeRisk(before: ColumnDef, after: ColumnDef): string | undefined {
    return typeChange(this.d, before.type, after.type) === 'other' ? tr('Changing "{0}" from {1} to {2} can fail, or lose values.', after.name, before.type, after.type) : undefined;
  }

  private alterPgColumn(before: ColumnDef, after: ColumnDef): void {
    const col = `ALTER TABLE ${this.oldRel} ALTER COLUMN ${ident(this.d, after.name)}`;
    const retype = this.retypes(before, after);
    const change = typeChange(this.d, before.type, after.type);
    // a change of type that is more than a widening converts the default along with the values, and a default that cannot be
    // converted stops it: it is taken off while the type changes, and put back
    const recast = retype && change === 'other';
    // an identity that goes first: a default cannot be set while the column is one
    if (before.identity && !after.identity) this.add(`${col} DROP IDENTITY;`, tr('Make {0} an ordinary column', after.name));
    if (recast && before.default !== undefined) this.add(`${col} DROP DEFAULT;`, tr('Drop the default of {0} while its type changes', after.name));
    if (retype) {
      const collate = after.collation ? ` COLLATE ${after.collation}` : '';
      // without USING, lengthening a text and the like is not a rewrite of the table; a change that is not that needs the conversion spelt out
      const using = change === 'other' ? ` USING ${ident(this.d, after.name)}::${after.type}` : '';
      this.add(`${col} TYPE ${after.type}${collate}${using};`, tr('Change the type of {0} from {1} to {2}', after.name, before.type, after.type), this.typeRisk(before, after));
    }
    const defaultChanged = before.default !== after.default;
    if (after.default !== undefined && (defaultChanged || (recast && before.default !== undefined))) this.add(`${col} SET DEFAULT ${after.default};`, tr('Set the default of {0}', after.name));
    else if (after.default === undefined && defaultChanged && !recast) this.add(`${col} DROP DEFAULT;`, tr('Drop the default of {0}', after.name));
    if (before.nullable !== after.nullable) this.add(`${col} ${after.nullable ? 'DROP' : 'SET'} NOT NULL;`, after.nullable ? tr('Allow NULL in {0}', after.name) : tr('Make {0} NOT NULL', after.name));
    if (!before.identity && after.identity) this.add(`${col} ADD ${identitySql(after.identity)};`, tr('Make {0} an identity', after.name));
    else if (before.identity && after.identity) this.pgIdentity(col, after.name, before.identity, after.identity);
  }

  private pgIdentity(col: string, name: string, before: IdentityDef, after: IdentityDef): void {
    if (before.mode !== after.mode) this.add(`${col} SET GENERATED ${after.mode === 'always' ? 'ALWAYS' : 'BY DEFAULT'};`, tr('Set {0} to be generated {1}', name, after.mode));
    const option = (changed: boolean, sql: string): void => {
      if (changed) this.add(`${col} ${sql};`, tr('Change the sequence of {0}', name));
    };
    option(before.increment !== after.increment, `SET INCREMENT BY ${after.increment}`);
    option(before.start !== after.start, `SET START WITH ${after.start}`);
    option(before.min !== after.min, after.min === undefined ? 'SET NO MINVALUE' : `SET MINVALUE ${after.min}`);
    option(before.max !== after.max, after.max === undefined ? 'SET NO MAXVALUE' : `SET MAXVALUE ${after.max}`);
    option(before.cache !== after.cache, `SET CACHE ${after.cache ?? '1'}`);
    option(Boolean(before.cycle) !== Boolean(after.cycle), after.cycle ? 'SET CYCLE' : 'SET NO CYCLE');
  }

  private alterMssqlColumn(before: ColumnDef, after: ColumnDef): void {
    const retype = this.retypes(before, after);
    const released = this.retyped.has(before.name);
    const defaultChanged = before.default !== after.default;
    // a default constraint is named: it goes, by that name, when it changes or when the type under it does
    if (before.default !== undefined && before.defaultName && (defaultChanged || released)) this.dropConstraint('default', before.defaultName, tr('Drop the default of {0}', after.name));
    if (retype || before.nullable !== after.nullable) {
      const collate = after.collation ? ` COLLATE ${after.collation}` : '';
      this.add(`ALTER TABLE ${this.oldRel} ALTER COLUMN ${ident(this.d, after.name)} ${after.type}${collate} ${after.nullable ? 'NULL' : 'NOT NULL'};`, retype ? tr('Change the type of {0} from {1} to {2}', after.name, before.type, after.type) : after.nullable ? tr('Allow NULL in {0}', after.name) : tr('Make {0} NOT NULL', after.name), retype ? this.typeRisk(before, after) : undefined);
    }
    if (after.default !== undefined && (defaultChanged || (released && before.default !== undefined))) {
      const name = after.defaultName && !after.defaultSystemNamed ? after.defaultName : `DF_${this.c.name}_${after.name}`;
      this.add(`ALTER TABLE ${this.oldRel} ADD CONSTRAINT ${ident(this.d, name)} DEFAULT ${after.default} FOR ${ident(this.d, after.name)};`, tr('Set the default of {0}', after.name));
    }
  }

  /**
   * MySQL restates the whole column to change its type, whether it can be NULL, its collation, its comment or whether it counts; a
   * default alone has statements of its own.
   */
  private alterMysqlColumn(before: ColumnDef, after: ColumnDef): void {
    const retype = this.retypes(before, after);
    const restated = retype || before.nullable !== after.nullable || Boolean(before.identity) !== Boolean(after.identity) || (before.comment ?? '') !== (after.comment ?? '');
    if (restated) {
      // (the default is part of the definition: it is said again, so that a change of type does not drop it)
      const note = retype ? tr('Change the type of {0} from {1} to {2}', after.name, before.type, after.type) : before.nullable !== after.nullable ? (after.nullable ? tr('Allow NULL in {0}', after.name) : tr('Make {0} NOT NULL', after.name)) : tr('Change {0}', after.name);
      const risk = retype ? this.typeRisk(before, after) : before.nullable && !after.nullable ? tr('Making "{0}" NOT NULL fails, or turns NULL into a default, if a row has no value there.', after.name) : undefined;
      this.add(`ALTER TABLE ${this.oldRel} MODIFY COLUMN ${columnSql(this.d, after)};`, note, risk);
      return;
    }
    if (before.default !== after.default) {
      const col = `ALTER TABLE ${this.oldRel} ALTER COLUMN ${ident(this.d, after.name)}`;
      this.add(after.default === undefined ? `${col} DROP DEFAULT;` : `${col} SET DEFAULT ${after.default};`, after.default === undefined ? tr('Drop the default of {0}', after.name) : tr('Set the default of {0}', after.name));
    }
  }

  /** Oracle modifies only what changes: a type, a default, whether NULL is allowed (saying it again is an error), an identity. */
  private alterOracleColumn(before: ColumnDef, after: ColumnDef): void {
    const col = ident(this.d, after.name);
    const modify = (clause: string, note: string, risky?: string): void => this.add(`ALTER TABLE ${this.oldRel} MODIFY (${col} ${clause});`, note, risky);
    if (before.identity && !after.identity) modify('DROP IDENTITY', tr('Make {0} an ordinary column', after.name));
    if (this.retypes(before, after)) {
      const collate = after.collation ? ` COLLATE ${after.collation}` : '';
      modify(`${after.type}${collate}`, tr('Change the type of {0} from {1} to {2}', after.name, before.type, after.type), this.typeRisk(before, after));
    }
    if (before.default !== after.default && !after.identity) modify(after.default === undefined ? 'DEFAULT NULL' : `DEFAULT ${after.default}`, after.default === undefined ? tr('Drop the default of {0}', after.name) : tr('Set the default of {0}', after.name));
    if (before.nullable !== after.nullable) modify(after.nullable ? 'NULL' : 'NOT NULL', after.nullable ? tr('Allow NULL in {0}', after.name) : tr('Make {0} NOT NULL', after.name), after.nullable ? undefined : tr('Making "{0}" NOT NULL fails if a row has no value there.', after.name));
    if (after.identity && (!before.identity || before.identity.mode !== after.identity.mode)) modify(identitySql(after.identity), tr('Make {0} an identity', after.name), before.identity ? undefined : tr('"{0}" must have no default, and Oracle asks that the column has no NULL.', after.name));
  }

  private addColumns(): void {
    for (const column of this.columns.added) {
      this.add(`ALTER TABLE ${this.oldRel} ADD ${this.pg || this.d === 'mysql' ? 'COLUMN ' : ''}${columnSql(this.d, column)};`, tr('Add the column {0}', column.name));
    }
  }

  private comments(): void {
    const { o, c } = this;
    const target = { schema: c.schema, name: c.name };
    const before = o.comment ?? '';
    const after = c.comment ?? '';
    if (before !== after) this.comment(target, undefined, o.comment, c.comment, tr('Change the comment of the table {0}', c.name));
    // (MySQL says a column's comment in the column's definition, which was restated when it changed)
    if (this.d === 'mysql') return;
    for (const { before: was, after: is } of this.columns.kept) {
      if ((was.comment ?? '') !== (is.comment ?? '')) this.comment(target, is.name, was.comment, is.comment, tr('Change the comment of {0}', is.name));
    }
    for (const column of this.columns.added) if (column.comment) this.comment(target, column.name, undefined, column.comment, tr('Comment on {0}', column.name));
  }

  private comment(table: { schema: string; name: string }, column: string | undefined, was: string | undefined, is: string | undefined, note: string): void {
    if (this.d === 'mysql') {
      this.add(`ALTER TABLE ${qualified(this.d, table.schema, table.name)} COMMENT = ${literal(this.d, is ?? '')};`, note);
      return;
    }
    if (this.pg || this.d === 'oracle') {
      const on = column === undefined ? `TABLE ${qualified(this.d, table.schema, table.name)}` : `COLUMN ${qualified(this.d, table.schema, table.name)}.${ident(this.d, column)}`;
      // (an empty comment is how Oracle takes one off)
      this.add(is ? addCommentSql(this.d, table, column, is) : `COMMENT ON ${on} IS ${this.pg ? 'NULL' : "''"};`, note);
      return;
    }
    const path = `N'SCHEMA', ${literal(this.d, table.schema)}, N'TABLE', ${literal(this.d, table.name)}${column === undefined ? '' : `, N'COLUMN', ${literal(this.d, column)}`}`;
    if (!is) this.add(`EXEC sp_dropextendedproperty N'MS_Description', ${path};`, note);
    else if (!was) this.add(addCommentSql(this.d, table, column, is), note);
    else this.add(`EXEC sp_updateextendedproperty N'MS_Description', ${literal(this.d, is)}, ${path};`, note);
  }
}

/** The statements that turn `original` into `current` (or make `current`, when there is no original), and what is wrong if the table cannot be made so. */
export function planChanges(original: TableDef | undefined, current: TableDef, dialect: Dialect): Plan {
  const problems = validate(current, dialect);
  if (!original) {
    const note = (sql: string): string => {
      if (/^CREATE (UNLOGGED )?TABLE/.test(sql)) return tr('Create the table {0}', current.name);
      if (/^CREATE (UNIQUE |BITMAP |FULLTEXT |SPATIAL )?(CLUSTERED |NONCLUSTERED )?INDEX/.test(sql)) return tr('Create the index {0}', /INDEX (\S+)/.exec(sql)?.[1] ?? '').trim();
      if (/^ALTER TABLE .* COMMENT =/.test(sql) || /^COMMENT ON/.test(sql) || /^EXEC sp_addextendedproperty/.test(sql)) return tr('Add a comment');
      if (/^ALTER TABLE/.test(sql)) return tr('Add a constraint');
      return tr('Add a comment');
    };
    return { problems, steps: problems.length > 0 ? [] : createTableList(current, dialect).map((sql) => ({ sql, note: note(sql) })) };
  }
  const planner = new Planner(original, current, dialect);
  planner.run();
  const all = [...problems, ...planner.problems];
  return { problems: all, steps: all.length > 0 ? [] : planner.steps };
}
