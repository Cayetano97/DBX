// Random edits to a table, planned, applied and read back, again and again: whatever the designer's edits do to a table, what
// comes back is the table that was edited, and the plan for it runs. The edits are the designer's own (src/ddl/design.ts), so the
// copy stays consistent; what is not known beforehand is whether the server accepts the statements the plan makes, in the order it
// makes them. Against the real dev databases (see bench/README.md); everything skips when the containers are not running.
// `DBX_FUZZ=N` runs N/8 sequences on each engine (N is 240 by default: 30); the seed of a failing one is in its name.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { planChanges, planScript } from '../../src/ddl/alter.ts';
import { addCheck, addColumn, addForeignKey, addIndex, addUnique, removeColumn, renameColumn, setInPrimaryKey, startDesign, withoutOrigins } from '../../src/ddl/design.ts';
import type { ColumnDef, TableDef } from '../../src/ddl/model.ts';
import { parseType } from '../../src/ddl/types.ts';
import type { Dialect } from '../../src/sql/tokenize.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import { random } from '../intelli.ts';
import { targets, type Raw } from './helpers.ts';
import { createSchema, dropSchema } from './schemas.ts';
import { summary } from './summary.ts';

const available = await targets();

if (available.length === 0) test('DDL fuzz tests', { skip: 'dev containers are not running' }, () => {});

const SEQUENCES = Math.max(3, Math.floor(Number(process.env.DBX_FUZZ ?? 240) / 8));
const ROUNDS = 6;

/** Types a column can be given, by family: a change inside a family, or between the number and text families, works on an empty table. */
const TYPES: Record<'pg' | 'mssql', Record<string, string[]>> = {
  pg: { int: ['smallint', 'integer', 'bigint'], num: ['numeric(10,2)', 'numeric(12,4)'], text: ['text', 'character varying(20)', 'character varying(50)'], bool: ['boolean'], date: ['date'] },
  mssql: { int: ['tinyint', 'smallint', 'int', 'bigint'], num: ['decimal(10,2)', 'decimal(12,4)'], text: ['nvarchar(20)', 'nvarchar(50)', 'varchar(20)', 'nvarchar(max)'], bool: ['bit'], date: ['date', 'datetime2(3)'] },
};
const DEFAULTS: Record<'pg' | 'mssql', Record<string, string[]>> = {
  pg: { int: ['0', '7'], num: ['0', '1.5'], text: ["'x'", "'hello'"], bool: ['true', 'false'], date: ["'2020-01-01'"] },
  mssql: { int: ['((0))', '((7))'], num: ['((0))', '((1.5))'], text: ["(N'x')", "(N'hello')"], bool: ['((0))', '((1))'], date: ["('2020-01-01')"] },
};

const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)];

function familyOf(dialect: 'pg' | 'mssql', type: string): string | undefined {
  const { base } = parseType(dialect, type);
  const canonical = (list: string[]): boolean => list.some((t) => parseType(dialect, t).base === base);
  return Object.keys(TYPES[dialect]).find((family) => canonical(TYPES[dialect][family]));
}

/** Whether the server can put an index (or a key) on this column. */
const indexable = (dialect: 'pg' | 'mssql', column: ColumnDef): boolean => !(dialect === 'mssql' && /\(max\)/i.test(column.type)) && !column.generated;

for (const target of available) {
  const dialect: 'pg' | 'mssql' = target.name === 'postgres' ? 'pg' : 'mssql';
  const pg = dialect === 'pg';

  describe(`${target.name} random edits`, () => {
    let conn: DbConnection;
    let raw: Raw;

    before(async () => {
      raw = await target.raw();
      await createSchema(target.name, 'ddlfz', raw);
      await raw.run(pg ? 'CREATE TABLE ddlfz.parent (id integer PRIMARY KEY)' : 'CREATE TABLE ddlfz.parent (id int NOT NULL PRIMARY KEY)');
      conn = await target.open();
    });
    after(async () => {
      await conn?.close();
      await dropSchema(target.name, 'ddlfz', raw).catch(() => undefined);
      await raw?.close();
    });

    /** One random edit, if there is one to make: false when what it picked did not apply. */
    function oneEdit(rand: () => number, table: TableDef, taken: { n: number }): boolean {
      const editable = table.columns.filter((c) => c.name !== 'id' && !c.generated);
      const inKeyOrIndex = (c: ColumnDef): boolean => Boolean(table.primaryKey?.columns.some((k) => k.name === c.name)) || table.uniques.some((u) => u.columns.some((k) => k.name === c.name)) || table.indexes.some((i) => [...i.columns.map((k) => k.name), ...i.include].includes(c.name));
      const inForeignKey = (c: ColumnDef): boolean => table.foreignKeys.some((k) => k.columns.includes(c.name));
      const inCheck = (c: ColumnDef): boolean => table.checks.some((k) => k.expr.includes(c.name));
      const name = (base: string): string => `${base}${++taken.n}`;
      switch (Math.floor(rand() * 16)) {
        case 0:
        case 1: {
          const family = pick(rand, Object.keys(TYPES[dialect]));
          const type = pick(rand, TYPES[dialect][family]);
          const column = addColumn(table, dialect, { name: name('c'), type, nullable: rand() < 0.7 });
          if (rand() < 0.5) column.default = pick(rand, DEFAULTS[dialect][family]);
          if (!column.nullable && column.default === undefined) column.default = pick(rand, DEFAULTS[dialect][family]);
          if (rand() < 0.3) column.comment = `about ${column.name}`;
          return true;
        }
        case 2: {
          if (editable.length === 0) return false;
          removeColumn(table, dialect, pick(rand, editable).name);
          return true;
        }
        case 3: {
          if (editable.length === 0) return false;
          renameColumn(table, dialect, pick(rand, editable).name, name('r'));
          return true;
        }
        case 4: {
          // the type changes, inside its family or to text and back; what depends on it has to still make sense
          const candidates = editable.filter((c) => !inForeignKey(c) && familyOf(dialect, c.type) !== undefined);
          if (candidates.length === 0) return false;
          const column = pick(rand, candidates);
          const family = familyOf(dialect, column.type)!;
          const to = rand() < 0.7 ? family : pick(rand, family === 'text' ? ['int', 'num'] : family === 'int' || family === 'num' ? ['text', family === 'int' ? 'num' : 'int'] : [family]);
          const type = pick(rand, TYPES[dialect][to]);
          if (to !== family) {
            delete column.default;
            table.checks = table.checks.filter((c) => !c.expr.includes(column.name));
          }
          // a column that a key or an index is on stays one the server can index
          if (inKeyOrIndex(column) && !indexable(dialect, { ...column, type })) return false;
          // a default has to be one the new type can hold
          if (column.default !== undefined) column.default = pick(rand, DEFAULTS[dialect][to]);
          column.type = type;
          return true;
        }
        case 5: {
          const candidates = editable.filter((c) => !table.primaryKey?.columns.some((k) => k.name === c.name));
          if (candidates.length === 0) return false;
          const column = pick(rand, candidates);
          column.nullable = !column.nullable;
          if (!column.nullable && column.default === undefined && rand() < 0.5) column.default = pick(rand, DEFAULTS[dialect][familyOf(dialect, column.type) ?? 'int']);
          return true;
        }
        case 6: {
          if (editable.length === 0) return false;
          const column = pick(rand, editable);
          const family = familyOf(dialect, column.type);
          if (!family) return false;
          if (column.default !== undefined && rand() < 0.4) delete column.default;
          else column.default = pick(rand, DEFAULTS[dialect][family]);
          return true;
        }
        case 7: {
          const candidates = editable.filter((c) => indexable(dialect, c));
          if (candidates.length === 0) return false;
          const column = pick(rand, candidates);
          setInPrimaryKey(table, dialect, column.name, !table.primaryKey?.columns.some((k) => k.name === column.name));
          return true;
        }
        case 8: {
          const candidates = editable.filter((c) => indexable(dialect, c));
          if (candidates.length === 0) return false;
          if (table.uniques.length > 0 && rand() < 0.4) table.uniques.splice(Math.floor(rand() * table.uniques.length), 1);
          else addUnique(table, dialect, [...new Set([pick(rand, candidates).name, pick(rand, candidates).name])]);
          return true;
        }
        case 9: {
          const candidates = table.columns.filter((c) => indexable(dialect, c));
          if (candidates.length === 0) return false;
          if (table.indexes.length > 0 && rand() < 0.4) table.indexes.splice(Math.floor(rand() * table.indexes.length), 1);
          else addIndex(table, dialect, [...new Set([pick(rand, candidates).name, pick(rand, candidates).name])], rand() < 0.3);
          return true;
        }
        case 10: {
          const numeric = editable.filter((c) => ['int', 'num'].includes(familyOf(dialect, c.type) ?? ''));
          if (table.checks.length > 0 && rand() < 0.4) {
            table.checks.splice(Math.floor(rand() * table.checks.length), 1);
            return true;
          }
          if (numeric.length === 0) return false;
          const column = pick(rand, numeric);
          addCheck(table, dialect, pg ? `${column.name} > -1000` : `[${column.name}]>(-1000)`);
          return true;
        }
        case 11: {
          table.name = name('t');
          return true;
        }
        case 12: {
          if (rand() < 0.5) table.comment = rand() < 0.7 ? `table ${name('')}` : undefined;
          else if (editable.length > 0) {
            const column = pick(rand, editable);
            if (rand() < 0.7) column.comment = `column ${name('')}`;
            else delete column.comment;
          }
          return true;
        }
        case 13: {
          // (SQL Server wants the column and the key it points to to be of one type exactly: the key is an int)
          const candidates = editable.filter((c) => familyOf(dialect, c.type) === 'int' && !inCheck(c) && (pg ? c.type !== 'smallint' : c.type === 'int'));
          if (candidates.length === 0) return false;
          const column = pick(rand, candidates);
          if (table.foreignKeys.some((k) => k.columns.includes(column.name))) return false;
          // the key it points to is an int: a column of another integer size is compared with it (the servers allow that)
          addForeignKey(table, dialect, [column.name], { schema: table.schema, table: 'parent', columns: ['id'] });
          return true;
        }
        case 14: {
          if (table.foreignKeys.length === 0) return false;
          table.foreignKeys.splice(Math.floor(rand() * table.foreignKeys.length), 1);
          return true;
        }
        default: {
          // a column that is in a key goes back to being an ordinary one
          if (!table.primaryKey || table.primaryKey.columns.length === 0) return false;
          const key = pick(rand, table.primaryKey.columns);
          if (key.name === 'id' && table.primaryKey.columns.length === 1) return false;
          setInPrimaryKey(table, dialect, key.name, false);
          return true;
        }
      }
    }

    for (let sequence = 0; sequence < SEQUENCES; sequence++) {
      const seed = 1000 + sequence;
      test(`sequence ${seed}`, async () => {
        const rand = random(seed);
        const first = `fz${seed}`;
        await raw.run(
          pg
            ? `CREATE TABLE ddlfz.${first} (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, a integer, b text, c numeric(10,2))`
            : `CREATE TABLE ddlfz.${first} (id int IDENTITY(1,1) NOT NULL CONSTRAINT PK_${first} PRIMARY KEY, a int NULL, b nvarchar(20) NULL, c decimal(10,2) NULL)`,
        );
        let name = first;
        const taken = { n: 0 };
        const history: string[] = [];
        try {
          for (let round = 0; round < ROUNDS; round++) {
            const original = await conn.tableDefinition('ddlfz', name);
            const current = startDesign(original);
            let made = 0;
            for (let tries = 0; tries < 12 && made < 1 + Math.floor(rand() * 3); tries++) if (oneEdit(rand, current, taken)) made++;
            const plan = planChanges(original, current, dialect);
            const script = planScript(plan);
            assert.deepEqual(plan.problems, [], `round ${round}: the edits left the table with problems\n${history.join('\n')}\n${script}`);
            history.push(`-- round ${round}\n${script}`);
            const result = await conn.applyDdl(plan.steps.map((s) => s.sql));
            assert.deepEqual(result, { ok: true }, `round ${round}: the server refused\n${history.join('\n')}`);
            name = current.name;
            const again = await conn.tableDefinition('ddlfz', name);
            assert.deepEqual(summary(again, dialect), summary(withoutOrigins(current), dialect), `round ${round}: the table is not what was edited\n${history.join('\n')}`);
            assert.deepEqual(planChanges(again, startDesign(again), dialect).steps, [], `round ${round}: something would still change\n${history.join('\n')}`);
          }
        } finally {
          await raw.run(`DROP TABLE IF EXISTS ddlfz.${name}`).catch(() => undefined);
          await raw.run(`DROP TABLE IF EXISTS ddlfz.${first}`).catch(() => undefined);
        }
      });
    }
  });
}
