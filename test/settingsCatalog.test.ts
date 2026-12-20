import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONNECTION_OVERRIDES, SETTINGS_CATALOG, SETTING_BY_KEY, SETTING_SECTIONS, validateSettingValue } from '../src/settings/catalog.ts';
import { LANGUAGES } from '../src/shared/language.ts';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { enum?: string[]; enumDescriptions?: string[]; default?: unknown; scope?: string }> } };
};
const declared = pkg.contributes.configuration.properties;

/** Edited as collections on the page, not as fields: the connection list and the MCP share list. */
const COLLECTIONS = ['dbx.connections', 'dbx.mcp.connections'];

test('the catalogue covers every declared setting exactly once', () => {
  const keys = SETTINGS_CATALOG.map((d) => d.key);
  assert.equal(new Set(keys).size, keys.length, 'a setting is catalogued twice');
  assert.deepEqual(new Set([...keys, ...COLLECTIONS]), new Set(Object.keys(declared)));
});

test('every field sits in a declared section and its options match the manifest', () => {
  const sections = new Set(SETTING_SECTIONS.map((s) => s.id));
  for (const def of SETTINGS_CATALOG) {
    assert.ok(sections.has(def.section), `${def.key} is in no section`);
    assert.ok(def.label.length > 0 && def.help.length > 0, `${def.key} needs a label and help`);
    const manifest = declared[def.key];
    assert.ok(manifest, `${def.key} is not declared`);
    if (manifest.enum) assert.deepEqual((def.options ?? []).map((o) => o.value), manifest.enum, `${def.key} options differ from the manifest`);
    if (manifest.scope === 'application') assert.equal(def.appOnly, true, `${def.key} is application-scoped but the catalogue allows workspace edits`);
  }
});

test('per-connection overrides point at catalogued settings', () => {
  for (const key of Object.keys(CONNECTION_OVERRIDES)) assert.ok(SETTING_BY_KEY.has(key), `${key} is overridden but not catalogued`);
});

test('values are validated against their control, range and options', () => {
  const num = SETTING_BY_KEY.get('dbx.sql.timeoutSeconds')!;
  assert.equal(validateSettingValue(num, 30), undefined);
  assert.match(validateSettingValue(num, -1) ?? '', /at least 0/);
  assert.match(validateSettingValue(num, 1.5) ?? '', /whole number/);
  assert.match(validateSettingValue(num, '30') ?? '', /number/);
  const ranged = SETTING_BY_KEY.get('dbx.mcp.port')!;
  assert.match(validateSettingValue(ranged, 80) ?? '', /at least 1024/);
  assert.match(validateSettingValue(ranged, 70000) ?? '', /at most 65535/);
  const choice = SETTING_BY_KEY.get('dbx.sql.transactionMode')!;
  assert.equal(validateSettingValue(choice, 'manual'), undefined);
  assert.match(validateSettingValue(choice, 'sometimes') ?? '', /options/);
  const flag = SETTING_BY_KEY.get('dbx.sql.parameters')!;
  assert.equal(validateSettingValue(flag, false), undefined);
  assert.match(validateSettingValue(flag, 'off') ?? '', /on or off/);
  const nullText = SETTING_BY_KEY.get('dbx.export.nullText')!;
  assert.equal(validateSettingValue(nullText, 'NULL'), undefined);
  assert.match(validateSettingValue(nullText, 'a"b') ?? '', /quotes/);
  assert.match(validateSettingValue(nullText, 'a\nb') ?? '', /line breaks/);
});
test('the language setting offers auto, English and every translated language', () => {
  const def = SETTING_BY_KEY.get('dbx.language');
  assert.ok(def, 'dbx.language is not catalogued');
  assert.equal(def.section, 'appearance');
  assert.equal(def.control, 'select');
  assert.equal(def.appOnly, true);
  assert.deepEqual((def.options ?? []).map((o) => o.value), [...LANGUAGES]);
  const manifest = declared['dbx.language'];
  assert.equal(manifest.default, 'auto');
  assert.equal(manifest.scope, 'application');
  assert.equal(manifest.enumDescriptions?.length, LANGUAGES.length);
  for (const value of LANGUAGES) assert.equal(validateSettingValue(def, value), undefined);
  assert.match(validateSettingValue(def, 'pt') ?? '', /options/);
});
