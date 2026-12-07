import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChangeSet, DEFAULT_VALUE, NULL_VALUE, rowId, textValue, type Change } from '../src/table/changes.ts';

const key = (id: number) => [String(id)];

/** Applies an action the way the host does: the change goes in, and its `before` is what undo would put back. */
const run = (set: ChangeSet, change: Change | undefined): Change => {
  assert.ok(change, 'the action was expected to change something');
  set.set(change.after);
  return change;
};

test('editing a cell remembers the value read from the database; typing it back drops the change', () => {
  const set = new ChangeSet();
  const edit = run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Anna')));
  assert.deepEqual(edit.before, [{ kind: 'update', id: rowId(key(1)), value: undefined }]);
  assert.equal(set.size, 1);
  assert.deepEqual(set.getUpdate(rowId(key(1)))?.cells.name, { original: 'Ann', value: textValue('Anna') });
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Ann')));
  assert.equal(set.empty, true, 'back to what the database has: nothing to save');
});

test('a second edit of a cell keeps the first original, and editing to the same value changes nothing', () => {
  const set = new ChangeSet();
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Anna')));
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Annie')));
  assert.deepEqual(set.getUpdate(rowId(key(1)))?.cells.name, { original: 'Ann', value: textValue('Annie') });
  assert.equal(set.planEdit(key(1), 'name', 'Ann', textValue('Annie')), undefined, 'same as pending');
  assert.equal(new ChangeSet().planEdit(key(2), 'name', 'Bob', textValue('Bob')), undefined, 'same as the database');
});

test('NULL and DEFAULT are values of their own', () => {
  const set = new ChangeSet();
  run(set, set.planEdit(key(1), 'note', 'text', NULL_VALUE));
  assert.deepEqual(set.getUpdate(rowId(key(1)))?.cells.note, { original: 'text', value: NULL_VALUE });
  assert.equal(new ChangeSet().planEdit(key(1), 'note', null, NULL_VALUE), undefined, 'NULL over NULL is nothing');
  run(set, set.planEdit(key(1), 'qty', '3', DEFAULT_VALUE));
  assert.deepEqual(set.getUpdate(rowId(key(1)))?.cells.qty, { original: '3', value: DEFAULT_VALUE });
  assert.notEqual(new ChangeSet().planEdit(key(1), 'qty', null, textValue('')), undefined, 'an empty string is not NULL');
});

test('deleting rows drops their pending edits, and undo brings both back', () => {
  const set = new ChangeSet();
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Anna')));
  const del = run(set, set.planDelete([key(1), key(2)]));
  assert.equal(set.getUpdate(rowId(key(1))), undefined);
  assert.equal(set.isDeleted(rowId(key(1))) && set.isDeleted(rowId(key(2))), true);
  assert.equal(set.planEdit(key(1), 'name', 'Ann', textValue('x')), undefined, 'a row marked for deletion cannot be edited');
  assert.equal(set.planDelete([key(1)]), undefined, 'already marked');
  set.set(del.before);
  assert.equal(set.isDeleted(rowId(key(1))), false);
  assert.deepEqual(set.getUpdate(rowId(key(1)))?.cells.name, { original: 'Ann', value: textValue('Anna') });
  set.set(del.after);
  assert.equal(set.isDeleted(rowId(key(2))), true, 'redo');
});

test('new rows: add, fill in, leave a cell at its default, discard', () => {
  const set = new ChangeSet();
  const first = run(set, set.planAdd());
  const second = run(set, set.planAdd());
  assert.deepEqual([first.after[0].id, second.after[0].id], ['1', '2']);
  run(set, set.planEditNew(1, 'name', textValue('x')));
  run(set, set.planEditNew(1, 'qty', NULL_VALUE));
  assert.deepEqual(set.getInsert(1)?.cells, { name: textValue('x'), qty: NULL_VALUE });
  run(set, set.planEditNew(1, 'qty', DEFAULT_VALUE));
  assert.deepEqual(set.getInsert(1)?.cells, { name: textValue('x') }, 'DEFAULT means leaving the cell out');
  assert.equal(set.planEditNew(1, 'qty', DEFAULT_VALUE), undefined);
  assert.equal(set.planEditNew(9, 'qty', NULL_VALUE), undefined, 'no such new row');
  run(set, set.planDiscard([{ n: 1 }]));
  assert.deepEqual(set.insertRows().map((r) => r.n), [2]);
  assert.equal(set.planAdd().after[0].id, '3', 'numbers are not reused');
  assert.equal(set.planDiscard([{ n: 1 }]), undefined);
});

test('discarding a row drops its edit or its deletion', () => {
  const set = new ChangeSet();
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Anna')));
  run(set, set.planDelete([key(2)]));
  const undo = run(set, set.planDiscard([{ key: key(1) }, { key: key(2) }, { key: key(3) }]));
  assert.equal(set.empty, true);
  set.set(undo.before);
  assert.equal(set.size, 2);
});

test('the pending changes survive a round trip through JSON (backups, a rebuilt page)', () => {
  const set = new ChangeSet();
  run(set, set.planEdit(['1', 'eu'], 'name', null, textValue('x')));
  run(set, set.planDelete([['2', 'us']]));
  run(set, set.planAdd());
  run(set, set.planAdd());
  run(set, set.planEditNew(2, 'qty', textValue('7')));
  const copy = new ChangeSet();
  copy.load(JSON.parse(JSON.stringify(set.all())));
  assert.deepEqual(copy.all(), set.all());
  assert.equal(copy.planAdd().after[0].id, '3', 'new rows keep counting from where they left off');
});

test('saving: deletes, then updates, then inserts, each tied back to its pending row', () => {
  const set = new ChangeSet();
  run(set, set.planAdd());
  run(set, set.planEdit(key(1), 'name', 'Ann', textValue('Anna')));
  run(set, set.planDelete([key(2)]));
  run(set, set.planEditNew(1, 'name', textValue('new')));
  const { ops, refs } = set.toOps();
  assert.deepEqual(ops.map((op) => op.type), ['delete', 'update', 'insert']);
  assert.deepEqual(refs, [
    { kind: 'delete', id: rowId(key(2)) },
    { kind: 'update', id: rowId(key(1)) },
    { kind: 'insert', id: '1' },
  ]);
  assert.deepEqual(ops[1], { type: 'update', key: key(1), cells: [{ column: 'name', original: 'Ann', value: textValue('Anna') }] });
  assert.deepEqual(ops[2], { type: 'insert', cells: [{ column: 'name', value: textValue('new') }] });
});

test('only some changes make the positions the table was read by stale', () => {
  const edit = new ChangeSet();
  run(edit, edit.planEdit(['1'], 'name', 'a', textValue('b')));
  assert.equal(edit.reshapes(['id']), false, 'a plain edit');
  run(edit, edit.planEdit(['1'], 'id', '1', textValue('9')));
  assert.equal(edit.reshapes(['id']), true, 'a key changed');
  const del = new ChangeSet();
  run(del, del.planDelete([['1']]));
  assert.equal(del.reshapes(['id']), true);
  const add = new ChangeSet();
  run(add, add.planAdd());
  assert.equal(add.reshapes(['id']), true);
});
