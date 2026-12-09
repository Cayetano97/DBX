import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allGroups, childGroups, countWithin, groupName, isWithin, moveGroup, normalizeGroup, parentGroup, validateGroupName } from '../src/core/groups.ts';
import { parseProfile, toStored, sameTarget } from '../src/core/profiles.ts';
import { parseRedisProfile, redisToStored } from '../src/redis/profile.ts';
import { parseMongoProfile, mongoToStored } from '../src/mongo/profile.ts';

test('normalizeGroup trims the parts and drops the empty ones', () => {
  assert.equal(normalizeGroup('  Clients / Acme  '), 'Clients/Acme');
  assert.equal(normalizeGroup('//a//b//'), 'a/b');
  assert.equal(normalizeGroup('   '), undefined);
  assert.equal(normalizeGroup(''), undefined);
  assert.equal(normalizeGroup(42), undefined);
  assert.equal(normalizeGroup(undefined), undefined);
});

test('a nested path is not cut to the 80-character limit of one name', () => {
  const path = 'Clients/' + 'x'.repeat(100);
  assert.equal(normalizeGroup(path), path);
});

test('names and parents', () => {
  assert.equal(groupName('a/b/c'), 'c');
  assert.equal(groupName('a'), 'a');
  assert.equal(parentGroup('a/b/c'), 'a/b');
  assert.equal(parentGroup('a'), undefined);
});

test('isWithin does not take a name that only starts the same for a folder inside', () => {
  assert.equal(isWithin('a', 'a'), true);
  assert.equal(isWithin('a/b', 'a'), true);
  assert.equal(isWithin('ab', 'a'), false);
  assert.equal(isWithin('a', 'a/b'), false);
});

test('childGroups lists the folders directly inside, at any depth below', () => {
  const groups = ['Prod/eu', 'Prod/us', 'Prod', 'Dev', undefined, 'Dev/local/x'];
  assert.deepEqual(childGroups(groups, undefined).sort(), ['Dev', 'Prod']);
  assert.deepEqual(childGroups(groups, 'Prod').sort(), ['Prod/eu', 'Prod/us']);
  assert.deepEqual(childGroups(groups, 'Dev'), ['Dev/local']);
  assert.deepEqual(childGroups(groups, 'Prod/eu'), []);
});

test('moveGroup renames a folder and what is inside it, and only that', () => {
  assert.equal(moveGroup('a', 'a', 'b'), 'b');
  assert.equal(moveGroup('a/x', 'a', 'b'), 'b/x');
  assert.equal(moveGroup('ab', 'a', 'b'), 'ab');
  assert.equal(moveGroup('c', 'a', 'b'), 'c');
  assert.equal(moveGroup(undefined, 'a', 'b'), undefined);
  // taken out of the way: what was in it goes to the parent (the top when there is none)
  assert.equal(moveGroup('a', 'a', undefined), undefined);
  assert.equal(moveGroup('p/a', 'p/a', 'p'), 'p');
  assert.equal(moveGroup('p/a/x', 'p/a', 'p'), 'p/x');
});

test('allGroups includes the folders that only hold folders', () => {
  assert.deepEqual(allGroups(['b/c', undefined, 'a', 'b/c']), ['a', 'b', 'b/c']);
});

test('countWithin counts the connections in a folder and under it', () => {
  assert.equal(countWithin(['a', 'a/b', 'ab', undefined], 'a'), 2);
});

test('validateGroupName', () => {
  assert.equal(validateGroupName('Prod'), undefined);
  assert.match(validateGroupName('') ?? '', /required/);
  assert.match(validateGroupName('a/b') ?? '', /"\/"/);
  assert.match(validateGroupName('x'.repeat(200)) ?? '', /long/);
});

test('every kind of connection reads and writes its group, and a bad one is dropped', () => {
  const sql = parseProfile({ name: 'a', engine: 'pg', host: 'h', database: 'd', user: 'u', group: ' Prod / eu ' });
  assert.ok(sql.ok);
  assert.equal(sql.profile.group, 'Prod/eu');
  assert.equal(toStored(sql.profile).group, 'Prod/eu');
  const lite = parseProfile({ name: 'l', engine: 'sqlite', database: 'x.db', group: 'Local' });
  assert.ok(lite.ok);
  assert.equal(toStored(lite.profile).group, 'Local');
  const none = parseProfile({ name: 'n', engine: 'pg', host: 'h', database: 'd', user: 'u', group: '  ' });
  assert.ok(none.ok);
  assert.equal('group' in toStored(none.profile), false);

  const redis = parseRedisProfile({ name: 'r', engine: 'redis', host: 'h', group: 'Cache' });
  assert.ok(redis.ok);
  assert.equal(redisToStored(redis.profile).group, 'Cache');
  const mongo = parseMongoProfile({ name: 'm', engine: 'mongodb', host: 'h', group: 'Docs' });
  assert.ok(mongo.ok);
  assert.equal(mongoToStored(mongo.profile).group, 'Docs');
});

test('moving a connection to a group does not make it another server', () => {
  const a = parseProfile({ name: 'a', engine: 'pg', host: 'h', database: 'd', user: 'u' });
  const b = parseProfile({ name: 'a', engine: 'pg', host: 'h', database: 'd', user: 'u', group: 'Prod' });
  assert.ok(a.ok && b.ok);
  assert.equal(sameTarget(a.profile, b.profile), true);
});
