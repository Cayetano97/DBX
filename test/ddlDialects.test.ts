// The DDL of MySQL, SQLite and Oracle: scripts, type judgments, names, and the statements the designer plans. (PostgreSQL and SQL Server
// have their own files: ddlScript, ddlAlter, ddlTypes, ddlDesign.)
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planChanges, validate } from '../src/ddl/alter.ts';
import { addCheck, addColumn, addForeignKey, addIndex, addUnique, mentionsColumn, newTable, removeColumn, renameColumnsInExpression, setInPrimaryKey, startDesign } from '../src/ddl/design.ts';
import { emptyTable, type ColumnDef, type TableDef } from '../src/ddl/model.ts';
import { createTableList, createTableScript, definitionScript, deleteScript, dropScript, executeScript, foreignKeySql, indexSql, insertScript, keySql, literal, schemaScript, selectScript, updateScript } from '../src/ddl/script.ts';
import { canBeIdentity, canonicalType, typeChange } from '../src/ddl/types.ts';
import { needsQuote, quoteName } from '../src/sql/names.ts';

const column = (name: string, type: string, extra: Partial<ColumnDef> = {}): ColumnDef => ({ name, type, nullable: true, ...extra });

function mysqlItems(): TableDef {
  const t = emptyTable('shop', 'items');
  t.columns = [
    column('id', 'int', { nullable: false, identity: { mode: 'by default', start: '1', increment: '1' } }),
    column('name', 'varchar(20)', { nullable: false, default: "'x'", comment: "the item's name" }),
    column('qty', 'int unsigned'),
    column('total', 'int', { generated: { expr: '`qty` * 2', stored: true } }),
  ];
  t.primaryKey = { name: 'PRIMARY', columns: [{ name: 'id' }] };
  t.uniques = [{ name: 'uq_items_name', columns: [{ name: 'name' }] }];
  t.checks = [{ name: 'ck_items_qty', expr: '`qty` > 0' }];
  t.foreignKeys = [{ name: 'fk_items_qty', columns: ['qty'], refSchema: 'shop', refTable: 'units', refColumns: ['id'], onDelete: 'cascade', onUpdate: 'no action' }];
  t.indexes = [{ name: 'ix_items_qty', unique: false, columns: [{ name: 'qty', desc: true }], include: [], method: 'btree' }];
  t.comment = 'all the items';
  return t;
}

function sqliteItems(): TableDef {
  const t = emptyTable('main', 'items');
  t.columns = [
    column('id', 'INTEGER', { nullable: false, identity: { mode: 'by default', start: '1', increment: '1' } }),
    column('name', 'TEXT', { nullable: false, default: "'x'" }),
    column('qty', 'INTEGER'),
  ];
  t.primaryKey = { name: 'PK_items', columns: [{ name: 'id' }] };
  t.indexes = [{ name: 'ix_items_qty', unique: false, columns: [{ name: 'qty' }], include: [], where: 'qty > 1' }];
  return t;
}

function oracleItems(): TableDef {
  const t = emptyTable('SHOP', 'ITEMS');
  t.columns = [
    column('ID', 'NUMBER(10)', { nullable: false, identity: { mode: 'always', start: '1', increment: '1' } }),
    column('NAME', 'VARCHAR2(20 CHAR)', { nullable: false, default: "'x'" }),
    column('QTY', 'NUMBER(10)'),
    column('TOTAL', 'NUMBER', { generated: { expr: '"QTY" * 2', stored: false } }),
  ];
  t.primaryKey = { name: 'PK_ITEMS', columns: [{ name: 'ID' }] };
  t.uniques = [{ name: 'UQ_ITEMS_NAME', columns: [{ name: 'NAME' }] }];
  t.checks = [{ name: 'CK_ITEMS_QTY', expr: '"QTY" > 0' }];
  t.foreignKeys = [{ name: 'FK_ITEMS_QTY', columns: ['QTY'], refSchema: 'SHOP', refTable: 'UNITS', refColumns: ['ID'], onDelete: 'set null', onUpdate: 'no action' }];
  t.indexes = [{ name: 'IX_ITEMS_QTY', unique: false, columns: [{ name: 'QTY' }], include: [] }];
  t.comment = 'all the items';
  return t;
}

describe('names', () => {
  test('Oracle quotes what is not upper case, MySQL and SQLite what is not a plain word', () => {
    assert.equal(quoteName('oracle', 'ITEMS'), 'ITEMS');
    assert.equal(quoteName('oracle', 'items'), '"items"');
    assert.equal(quoteName('oracle', 'ORDER'), '"ORDER"');
    assert.equal(needsQuote('mysql', 'items'), false);
    assert.equal(needsQuote('mysql', 'order'), true);
    assert.equal(needsQuote('sqlite', 'my table'), true);
    assert.equal(quoteName('sqlite', 'items'), 'items');
  });
});

describe('MySQL scripts', () => {
  test('a table is written with backticks, AUTO_INCREMENT, comments inside the columns and a key with no name', () => {
    const sql = createTableScript(mysqlItems(), 'mysql');
    assert.match(sql, /CREATE TABLE `shop`\.`items` \(/);
    assert.match(sql, /`id` int NOT NULL AUTO_INCREMENT,/);
    assert.match(sql, /`name` varchar\(20\) NOT NULL DEFAULT 'x' COMMENT 'the item''s name',/);
    assert.match(sql, /`total` int GENERATED ALWAYS AS \(`qty` \* 2\) STORED NULL/);
    assert.match(sql, /^ {2}PRIMARY KEY \(`id`\)/m);
    assert.match(sql, /CONSTRAINT `uq_items_name` UNIQUE \(`name`\)/);
    assert.match(sql, /FOREIGN KEY \(`qty`\) REFERENCES `shop`\.`units` \(`id`\) ON DELETE CASCADE\n/);
    assert.match(sql, /CREATE INDEX `ix_items_qty` ON `shop`\.`items` \(`qty` DESC\) USING BTREE;/);
    assert.match(sql, /ALTER TABLE `shop`\.`items` COMMENT = 'all the items';/);
    assert.doesNotMatch(sql, /COMMENT ON/);
  });
  test('the key has no name, MySQL does not know SET DEFAULT, and a string has its backslashes doubled', () => {
    assert.equal(keySql('mysql', 'PRIMARY KEY', { name: 'whatever', columns: [{ name: 'a' }] }), 'PRIMARY KEY (`a`)');
    assert.equal(literal('mysql', String.raw`a\b'c`), String.raw`'a\\b''c'`);
    assert.equal(foreignKeySql('mysql', { ...mysqlItems().foreignKeys[0], onDelete: 'set default', onUpdate: 'restrict' }), 'CONSTRAINT `fk_items_qty` FOREIGN KEY (`qty`) REFERENCES `shop`.`units` (`id`) ON UPDATE RESTRICT');
  });
  test('select, insert, update, delete, drop and schema scripts', () => {
    const t = mysqlItems();
    assert.equal(selectScript('mysql', 'shop', 'items', ['id', 'name']), 'SELECT\n  `id`,\n  `name`\nFROM `shop`.`items`\nLIMIT 1000;\n');
    assert.match(insertScript(t, 'mysql'), /INSERT INTO `shop`\.`items` \(`id`, `name`, `qty`\)\nVALUES \(\n {2}DEFAULT, -- id int NOT NULL\n {2}DEFAULT, -- name varchar\(20\) NOT NULL\n {2}NULL {2}-- qty int unsigned\n\);/);
    assert.match(updateScript(t, 'mysql'), /^UPDATE `shop`\.`items`\nSET\n {2}`name` = `name`,\n {2}`qty` = `qty`\nWHERE `id` = NULL;/);
    assert.match(deleteScript(t, 'mysql'), /^DELETE FROM `shop`\.`items`\nWHERE `id` = NULL;/);
    assert.equal(dropScript('mysql', { kind: 'table', schema: 'shop', name: 'items' }), 'DROP TABLE IF EXISTS `shop`.`items`;\n');
    assert.equal(dropScript('mysql', { kind: 'trigger', schema: 'shop', name: 'trg', table: 'items' }), 'DROP TRIGGER IF EXISTS `shop`.`trg`;\n');
    assert.equal(schemaScript('mysql', 'shop'), 'CREATE SCHEMA `shop`;\n');
    assert.equal(insertScript({ ...emptyTable('s', 't'), columns: [column('g', 'int', { generated: { expr: '1', stored: false } })] }, 'mysql'), 'INSERT INTO `s`.`t` () VALUES ();\n');
  });
  test('calling a procedure gives OUT parameters a variable to fill, a function is selected', () => {
    assert.equal(executeScript('mysql', 'shop', { name: 'p', kind: 'procedure', args: 'IN a INT, OUT b VARCHAR(10), c TEXT', returns: '' }), 'CALL `shop`.`p`(NULL /* a INT */, @b, NULL /* c TEXT */);\nSELECT @b;\n');
    assert.equal(executeScript('mysql', 'shop', { name: 'f', kind: 'function', args: 'a INT', returns: 'int' }), 'SELECT `shop`.`f`(NULL /* a INT */);\n');
  });
  test('a definition: views are replaced in place, stored programs are dropped and written with a delimiter', () => {
    const view = 'CREATE ALGORITHM=UNDEFINED VIEW `shop`.`v` AS select 1 AS `a`';
    assert.equal(definitionScript('mysql', { kind: 'view', schema: 'shop', name: 'v' }, { text: view }, 'create'), `${view};\n`);
    assert.equal(definitionScript('mysql', { kind: 'view', schema: 'shop', name: 'v' }, { text: view }, 'alter'), 'CREATE OR REPLACE ALGORITHM=UNDEFINED VIEW `shop`.`v` AS select 1 AS `a`;\n');
    const procedure = 'CREATE PROCEDURE `shop`.`p`()\nBEGIN\n  SELECT 1;\nEND';
    assert.equal(definitionScript('mysql', { kind: 'procedure', schema: 'shop', name: 'p' }, { text: procedure }, 'create'), `DELIMITER $$\n${procedure}$$\nDELIMITER ;\n`);
    assert.equal(definitionScript('mysql', { kind: 'procedure', schema: 'shop', name: 'p' }, { text: procedure }, 'alter'), `DROP PROCEDURE IF EXISTS \`shop\`.\`p\`;\nDELIMITER $$\n${procedure}$$\nDELIMITER ;\n`);
  });
});

describe('SQLite scripts', () => {
  test('an auto-counting key is written on its column, and there is no comment, schema or DEFAULT placeholder', () => {
    const statements = createTableList(sqliteItems(), 'sqlite');
    assert.equal(statements[0], 'CREATE TABLE main.items (\n  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL DEFAULT \'x\',\n  qty INTEGER\n);');
    assert.equal(statements[1], 'CREATE INDEX ix_items_qty ON items (qty) WHERE qty > 1;');
    assert.match(insertScript(sqliteItems(), 'sqlite'), /VALUES \(\n {2}NULL, -- id INTEGER NOT NULL\n {2}NULL, -- name TEXT NOT NULL\n {2}NULL {2}-- qty INTEGER\n\);/);
    assert.equal(insertScript({ ...emptyTable('main', 't'), columns: [column('g', 'int', { generated: { expr: '1', stored: false } })] }, 'sqlite'), 'INSERT INTO main.t DEFAULT VALUES;\n');
    assert.equal(dropScript('sqlite', { kind: 'trigger', schema: 'main', name: 'trg' }), 'DROP TRIGGER IF EXISTS trg;\n');
    assert.equal(selectScript('sqlite', 'main', 'items', ['id']), 'SELECT\n  id\nFROM main.items\nLIMIT 1000;\n');
  });
  test('a view or trigger is dropped and made again to change it', () => {
    const text = 'CREATE VIEW v AS SELECT 1 AS a';
    assert.equal(definitionScript('sqlite', { kind: 'view', schema: 'main', name: 'v' }, { text }, 'create'), `${text};\n`);
    assert.equal(definitionScript('sqlite', { kind: 'view', schema: 'main', name: 'v' }, { text }, 'alter'), `DROP VIEW IF EXISTS v;\n${text};\n`);
  });
});

describe('Oracle scripts', () => {
  test('a table is written with identity, virtual columns, ON DELETE only and COMMENT ON', () => {
    const sql = createTableScript(oracleItems(), 'oracle');
    assert.match(sql, /CREATE TABLE SHOP\.ITEMS \(/);
    assert.match(sql, /ID NUMBER\(10\) GENERATED ALWAYS AS IDENTITY NOT NULL,/);
    assert.match(sql, /NAME VARCHAR2\(20 CHAR\) DEFAULT 'x' NOT NULL,/);
    assert.match(sql, /TOTAL NUMBER GENERATED ALWAYS AS \("QTY" \* 2\) VIRTUAL/);
    assert.match(sql, /CONSTRAINT FK_ITEMS_QTY FOREIGN KEY \(QTY\) REFERENCES SHOP\.UNITS \(ID\) ON DELETE SET NULL\n/);
    assert.match(sql, /CREATE INDEX SHOP\.IX_ITEMS_QTY ON SHOP\.ITEMS \(QTY\);/);
    assert.match(sql, /COMMENT ON TABLE SHOP\.ITEMS IS 'all the items';/);
  });
  test('Oracle has no ON UPDATE, no IF EXISTS and no LIMIT; a call of a procedure is a block', () => {
    assert.equal(foreignKeySql('oracle', { name: 'F', columns: ['A'], refSchema: 'S', refTable: 'T', refColumns: ['B'], onDelete: 'restrict', onUpdate: 'cascade' }), 'CONSTRAINT F FOREIGN KEY (A) REFERENCES S.T (B)');
    assert.equal(dropScript('oracle', { kind: 'table', schema: 'SHOP', name: 'ITEMS' }), 'DROP TABLE SHOP.ITEMS;\n');
    assert.equal(selectScript('oracle', 'SHOP', 'ITEMS', ['ID']), 'SELECT\n  ID\nFROM SHOP.ITEMS\nFETCH FIRST 1000 ROWS ONLY;\n');
    assert.equal(executeScript('oracle', 'SHOP', { name: 'P', kind: 'procedure', args: 'A IN NUMBER, B OUT VARCHAR2, C IN NUMBER DEFAULT 1', returns: '' }), 'DECLARE\n  v_b VARCHAR2;\nBEGIN\n  SHOP.P(NULL /* A */, v_b);\nEND;\n/\n');
    assert.equal(executeScript('oracle', 'SHOP', { name: 'F', kind: 'function', args: 'A IN NUMBER', returns: 'NUMBER' }), 'SELECT SHOP.F(NULL /* A */) FROM dual;\n');
  });
  test('a view is replaced in place; a PL/SQL unit gets its slash', () => {
    const view = 'CREATE VIEW SHOP.V AS SELECT 1 AS A FROM dual';
    assert.equal(definitionScript('oracle', { kind: 'view', schema: 'SHOP', name: 'V' }, { text: view }, 'alter'), 'CREATE OR REPLACE VIEW SHOP.V AS SELECT 1 AS A FROM dual;\n');
    const proc = 'CREATE OR REPLACE PROCEDURE SHOP.P IS BEGIN NULL; END P;';
    assert.equal(definitionScript('oracle', { kind: 'procedure', schema: 'SHOP', name: 'P' }, { text: proc }, 'alter'), `${proc}\n/\n`);
  });
});

describe('types', () => {
  test('MySQL: unsigned is its own kind of number, and text grows by size', () => {
    assert.equal(canonicalType('mysql', 'INTEGER'), 'int');
    assert.equal(canonicalType('mysql', 'int(11) unsigned'), 'int unsigned');
    assert.equal(typeChange('mysql', 'int', 'bigint'), 'widening');
    assert.equal(typeChange('mysql', 'bigint', 'int'), 'other');
    assert.equal(typeChange('mysql', 'int', 'int unsigned'), 'other');
    assert.equal(typeChange('mysql', 'varchar(20)', 'varchar(50)'), 'widening');
    assert.equal(typeChange('mysql', 'varchar(50)', 'varchar(20)'), 'other');
    assert.equal(typeChange('mysql', 'varchar(20)', 'text'), 'widening');
    assert.equal(typeChange('mysql', 'text', 'tinytext'), 'other');
    assert.equal(typeChange('mysql', 'decimal(10,2)', 'decimal(12,2)'), 'widening');
    assert.equal(canonicalType('mysql', "enum('a','b')"), "enum('a','b')");
  });
  test('Oracle: sizes with CHAR or BYTE, NUMBER precision and the types that fit in others', () => {
    assert.equal(typeChange('oracle', 'VARCHAR2(20 CHAR)', 'VARCHAR2(50 CHAR)'), 'widening');
    assert.equal(typeChange('oracle', 'VARCHAR2(50 CHAR)', 'VARCHAR2(20 CHAR)'), 'other');
    assert.equal(typeChange('oracle', 'CHAR(5)', 'VARCHAR2(5)'), 'widening');
    assert.equal(typeChange('oracle', 'NUMBER(5)', 'NUMBER(10)'), 'widening');
    assert.equal(typeChange('oracle', 'NUMBER', 'NUMBER(10)'), 'other');
    assert.equal(typeChange('oracle', 'DATE', 'TIMESTAMP(6)'), 'widening');
    assert.equal(canonicalType('oracle', 'timestamp'), 'timestamp(6)');
  });
  test('SQLite judges by affinity, and an identity is an INTEGER', () => {
    assert.equal(typeChange('sqlite', 'VARCHAR(20)', 'TEXT'), 'widening');
    assert.equal(typeChange('sqlite', 'INTEGER', 'TEXT'), 'other');
    assert.equal(canBeIdentity('sqlite', 'INTEGER'), true);
    assert.equal(canBeIdentity('sqlite', 'BIGINT'), false);
    assert.equal(canBeIdentity('mysql', 'bigint unsigned'), true);
    assert.equal(canBeIdentity('mysql', 'varchar(5)'), false);
    assert.equal(canBeIdentity('oracle', 'NUMBER(10)'), true);
    assert.equal(canBeIdentity('oracle', 'NUMBER(10,2)'), false);
  });
});

describe('the designer starts new tables and edits in the style of the engine', () => {
  test('new tables and new elements', () => {
    const my = newTable('shop', 'mysql');
    assert.deepEqual([my.name, my.columns[0].type, my.primaryKey?.name], ['new_table', 'int', 'PRIMARY']);
    const lite = newTable('main', 'sqlite');
    assert.deepEqual([lite.columns[0].type, lite.primaryKey?.name], ['INTEGER', 'PK_new_table']);
    const ora = newTable('SHOP', 'oracle', ['NEW_TABLE']);
    assert.deepEqual([ora.name, ora.columns[0].name, ora.columns[0].type, ora.columns[0].identity?.mode, ora.primaryKey?.name], ['NEW_TABLE_2', 'ID', 'NUMBER(10)', 'always', 'PK_NEW_TABLE_2']);
    assert.equal(addColumn(ora, 'oracle').name, 'NEW_COLUMN');
    assert.equal(addUnique(ora, 'oracle', ['ID']).name, 'UQ_NEW_TABLE_2_ID');
    assert.equal(addCheck(ora, 'oracle').name, 'CK_NEW_TABLE_2');
    assert.equal(addForeignKey(ora, 'oracle', ['ID'], { schema: 'SHOP', table: 'T', columns: ['ID'] }).name, 'FK_NEW_TABLE_2_ID');
    assert.equal(addIndex(ora, 'oracle', ['ID']).name, 'IX_NEW_TABLE_2_ID');
    const mt = newTable('shop', 'mysql');
    setInPrimaryKey(mt, 'mysql', 'id', false);
    setInPrimaryKey(mt, 'mysql', 'id', true);
    assert.equal(mt.primaryKey?.name, 'PRIMARY');
  });
  test('names are said in backticks too', () => {
    assert.equal(mentionsColumn('`qty` > 0', 'qty'), true);
    assert.equal(mentionsColumn("'qty' > 0", 'qty'), false);
    assert.equal(renameColumnsInExpression('`qty` > 0 AND qty < 5', new Map([['qty', 'amount']]), 'mysql'), '`amount` > 0 AND amount < 5');
  });
});

/** The statements that turn the table into what `edit` makes of a copy of it. */
function plan(dialect: 'mysql' | 'sqlite' | 'oracle', source: TableDef, edit: (t: TableDef) => void) {
  const current = startDesign(source);
  edit(current);
  return planChanges(source, current, dialect);
}
const sql = (p: ReturnType<typeof plan>): string[] => p.steps.map((s) => s.sql);

describe('MySQL plans', () => {
  test('nothing edited, nothing to do', () => {
    const p = plan('mysql', mysqlItems(), () => {});
    assert.deepEqual([p.steps, p.problems], [[], []]);
  });
  test('columns: add, drop, rename, retype (restating the column), default alone, and a comment', () => {
    const p = plan('mysql', mysqlItems(), (t) => {
      t.columns.push(column('price', 'decimal(10,2)', { default: '0' }));
      t.columns = t.columns.filter((c) => c.name !== 'total');
      const name = t.columns.find((c) => c.name === 'name')!;
      name.name = 'title';
      name.type = 'varchar(50)';
      t.uniques[0].columns = [{ name: 'title' }];
      t.columns.find((c) => c.name === 'qty')!.default = '1';
    });
    assert.deepEqual(sql(p), [
      'ALTER TABLE `shop`.`items` DROP COLUMN `total`;',
      'ALTER TABLE `shop`.`items` RENAME COLUMN `name` TO `title`;',
      "ALTER TABLE `shop`.`items` MODIFY COLUMN `title` varchar(50) NOT NULL DEFAULT 'x' COMMENT 'the item''s name';",
      'ALTER TABLE `shop`.`items` ALTER COLUMN `qty` SET DEFAULT 1;',
      'ALTER TABLE `shop`.`items` ADD COLUMN `price` decimal(10,2) NULL DEFAULT 0;',
    ]);
    assert.equal(p.steps[0].risky, 'Dropping the column "total" deletes its data.');
    assert.equal(p.steps[2].risky, undefined);
  });
  test('constraints are dropped by the word MySQL wants, and a rename of a foreign key or check is a drop and an add', () => {
    const p = plan('mysql', mysqlItems(), (t) => {
      t.foreignKeys[0].name = 'fk_renamed';
      t.checks = [];
      t.uniques[0].name = 'uq_renamed';
      t.indexes = [];
    });
    assert.deepEqual(sql(p), [
      'ALTER TABLE `shop`.`items` DROP FOREIGN KEY `fk_items_qty`;',
      'ALTER TABLE `shop`.`items` DROP CONSTRAINT `ck_items_qty`;',
      'DROP INDEX `ix_items_qty` ON `shop`.`items`;',
      'ALTER TABLE `shop`.`items` RENAME INDEX `uq_items_name` TO `uq_renamed`;',
      'ALTER TABLE `shop`.`items` ADD CONSTRAINT `fk_renamed` FOREIGN KEY (`qty`) REFERENCES `shop`.`units` (`id`) ON DELETE CASCADE;',
    ]);
    const key = plan('mysql', mysqlItems(), (t) => {
      t.primaryKey = undefined;
      t.columns[0].identity = undefined;
    });
    assert.equal(sql(key)[0], 'ALTER TABLE `shop`.`items` DROP PRIMARY KEY;');
  });
  test('the table is renamed and its comment changed; a table comment is an option', () => {
    const p = plan('mysql', mysqlItems(), (t) => {
      t.name = 'things';
      t.comment = 'new';
    });
    assert.deepEqual(sql(p), ['ALTER TABLE `shop`.`items` RENAME TO `things`;', "ALTER TABLE `shop`.`things` COMMENT = 'new';"]);
  });
  test('what makes no sense is told so', () => {
    const t = mysqlItems();
    t.columns.push(column('other', 'int', { identity: { mode: 'by default', start: '1', increment: '1' } }));
    assert.ok(validate(t, 'mysql').includes('MySQL allows one AUTO_INCREMENT column per table.'));
    const u = mysqlItems();
    u.foreignKeys[0].onDelete = 'set default';
    assert.match(validate(u, 'mysql').join('\n'), /does not accept SET DEFAULT/);
    const v = mysqlItems();
    v.primaryKey = undefined;
    assert.match(validate(v, 'mysql').join('\n'), /has to be the first column of a key/);
  });
});

describe('Oracle plans', () => {
  test('nothing edited, nothing to do', () => {
    const p = plan('oracle', oracleItems(), () => {});
    assert.deepEqual([p.steps, p.problems], [[], []]);
  });
  test('columns: only what changes is modified; saying NOT NULL again would be an error', () => {
    const p = plan('oracle', oracleItems(), (t) => {
      t.columns.find((c) => c.name === 'NAME')!.type = 'VARCHAR2(50 CHAR)';
      t.columns.find((c) => c.name === 'QTY')!.nullable = false;
      t.columns.find((c) => c.name === 'QTY')!.default = '0';
      t.columns.push(column('PRICE', 'NUMBER(10,2)', { default: '0' }));
      t.columns = t.columns.filter((c) => c.name !== 'TOTAL');
    });
    assert.deepEqual(sql(p), [
      'ALTER TABLE SHOP.ITEMS DROP COLUMN TOTAL;',
      'ALTER TABLE SHOP.ITEMS MODIFY (NAME VARCHAR2(50 CHAR));',
      'ALTER TABLE SHOP.ITEMS MODIFY (QTY DEFAULT 0);',
      'ALTER TABLE SHOP.ITEMS MODIFY (QTY NOT NULL);',
      'ALTER TABLE SHOP.ITEMS ADD PRICE NUMBER(10,2) DEFAULT 0;',
    ]);
    assert.equal(p.steps[1].risky, undefined);
    assert.match(p.steps[3].risky ?? '', /NOT NULL fails/);
  });
  test('renames use Oracle statements, an identity can be dropped, comments go with COMMENT ON', () => {
    const p = plan('oracle', oracleItems(), (t) => {
      t.uniques[0].name = 'UQ_RENAMED';
      t.indexes[0].name = 'IX_RENAMED';
      t.checks[0].name = 'CK_RENAMED';
      t.name = 'THINGS';
      t.comment = undefined;
      t.columns.find((c) => c.name === 'QTY')!.comment = 'how many';
    });
    assert.deepEqual(sql(p), [
      'ALTER TABLE SHOP.ITEMS RENAME CONSTRAINT UQ_ITEMS_NAME TO UQ_RENAMED;',
      'ALTER TABLE SHOP.ITEMS RENAME CONSTRAINT CK_ITEMS_QTY TO CK_RENAMED;',
      'ALTER INDEX SHOP.IX_ITEMS_QTY RENAME TO IX_RENAMED;',
      'ALTER TABLE SHOP.ITEMS RENAME TO THINGS;',
      "COMMENT ON TABLE SHOP.THINGS IS '';",
      "COMMENT ON COLUMN SHOP.THINGS.QTY IS 'how many';",
    ]);
    const drop = plan('oracle', oracleItems(), (t) => {
      t.columns[0].identity = undefined;
    });
    assert.deepEqual(sql(drop), ['ALTER TABLE SHOP.ITEMS MODIFY (ID DROP IDENTITY);']);
  });
  test('Oracle foreign keys have no ON UPDATE', () => {
    const t = oracleItems();
    t.foreignKeys[0].onUpdate = 'cascade';
    assert.match(validate(t, 'oracle').join('\n'), /no ON UPDATE/);
  });
});

describe('SQLite plans', () => {
  test('nothing edited, nothing to do', () => {
    const p = plan('sqlite', sqliteItems(), () => {});
    assert.deepEqual([p.steps, p.problems], [[], []]);
  });
  test('a rename, a plain new column and an index are done in place', () => {
    const p = plan('sqlite', sqliteItems(), (t) => {
      t.columns.find((c) => c.name === 'qty')!.name = 'amount';
      t.indexes[0].columns = [{ name: 'amount' }];
      t.indexes[0].where = 'amount > 1';
      t.columns.push(column('note', 'TEXT'));
      t.name = 'things';
    });
    // (SQLite follows a renamed column into the indexes that say it: they are left alone)
    assert.deepEqual(sql(p), ['ALTER TABLE main.items RENAME COLUMN qty TO amount;', 'ALTER TABLE main.items ADD COLUMN note TEXT;', 'ALTER TABLE main.items RENAME TO things;']);
    const moved = plan('sqlite', sqliteItems(), (t) => {
      t.indexes[0].unique = true;
      t.indexes[0].name = 'ix_renamed';
    });
    assert.deepEqual(sql(moved), ['DROP INDEX ix_items_qty;', 'CREATE UNIQUE INDEX ix_renamed ON items (qty) WHERE qty > 1;']);
  });
  test('anything else makes the table again: copy, drop, rename, indexes back', () => {
    const p = plan('sqlite', sqliteItems(), (t) => {
      t.columns.find((c) => c.name === 'qty')!.type = 'TEXT';
      t.columns.find((c) => c.name === 'name')!.nullable = true;
      t.columns = t.columns.filter((c) => c.name !== 'name' || true);
    });
    assert.deepEqual(sql(p), [
      'PRAGMA defer_foreign_keys = ON;',
      'CREATE TABLE main.new_items (\n  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  name TEXT DEFAULT \'x\',\n  qty TEXT\n);',
      'INSERT INTO main.new_items (id, name, qty) SELECT id, name, qty FROM main.items;',
      'DROP TABLE main.items;',
      'PRAGMA legacy_alter_table = ON;',
      'ALTER TABLE main.new_items RENAME TO items;',
      'PRAGMA legacy_alter_table = OFF;',
      'CREATE INDEX ix_items_qty ON items (qty) WHERE qty > 1;',
    ]);
    assert.match(p.steps[2].risky ?? '', /"qty" changes from INTEGER to TEXT/);
    assert.match(p.steps[3].risky ?? '', /triggers/);
  });
  test('a dropped column is dropped with its data; a new key or constraint rebuilds; a NOT NULL column with no default is a risk', () => {
    const dropped = plan('sqlite', sqliteItems(), (t) => removeColumn(t, 'sqlite', 'qty'));
    assert.match(dropped.steps[2].risky ?? '', /"qty" is dropped/);
    const unique = plan('sqlite', sqliteItems(), (t) => addUnique(t, 'sqlite', ['name']));
    assert.equal(sql(unique)[1].startsWith('CREATE TABLE main.new_items'), true);
    assert.match(sql(unique)[1], /CONSTRAINT UQ_items_name UNIQUE \(name\)/);
    const risky = plan('sqlite', sqliteItems(), (t) => t.columns.push(column('must', 'TEXT', { nullable: false })));
    assert.match(risky.steps[2].risky ?? '', /"must" is new and NOT NULL with no default/);
  });
  test('comments and a counting column that is not the whole key are not possible', () => {
    const t = sqliteItems();
    t.comment = 'x';
    assert.match(validate(t, 'sqlite').join('\n'), /no comment on a table/);
    const u = sqliteItems();
    u.primaryKey = { name: 'PK', columns: [{ name: 'id' }, { name: 'name' }] };
    assert.match(validate(u, 'sqlite').join('\n'), /whole primary key/);
  });
  test('a new table is created in one statement, then its indexes', () => {
    const t = newTable('main', 'sqlite');
    addIndex(t, 'sqlite', ['id']);
    const p = planChanges(undefined, t, 'sqlite');
    assert.deepEqual(p.problems, []);
    assert.equal(p.steps.length, 2);
    assert.match(p.steps[0].sql, /id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT/);
  });
});

describe('indexes', () => {
  test('indexSql by engine', () => {
    const unique = { name: 'ix', unique: true, columns: [{ name: 'a' }, { name: 'b', desc: true }], include: [] };
    assert.equal(indexSql('mysql', { schema: 's', name: 't' }, unique), 'CREATE UNIQUE INDEX `ix` ON `s`.`t` (`a`, `b` DESC);');
    assert.equal(indexSql('sqlite', { schema: 'main', name: 't' }, unique), 'CREATE UNIQUE INDEX ix ON t (a, b DESC);');
    assert.equal(indexSql('oracle', { schema: 'S', name: 'T' }, { ...unique, name: 'IX', columns: [{ name: 'A' }] }), 'CREATE UNIQUE INDEX S.IX ON S.T (A);');
    assert.equal(indexSql('mysql', { schema: 's', name: 't' }, { ...unique, raw: 'CREATE FULLTEXT INDEX `ft` ON `s`.`t` (`a`)' }), 'CREATE FULLTEXT INDEX `ft` ON `s`.`t` (`a`);');
  });
});
