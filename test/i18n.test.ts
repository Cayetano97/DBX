import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const read = (file: string): Record<string, string> => JSON.parse(readFileSync(join(root, file), 'utf8')) as Record<string, string>;
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { l10n?: string; contributes?: unknown };

/** The languages DBX is translated to (VS Code's names for them). */
const LOCALES = ['de', 'it', 'fr', 'es', 'ru', 'zh-cn', 'ja', 'ko'];

/** Every %key% the manifest asks for, wherever it is in package.json. */
function manifestKeys(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') for (const m of value.matchAll(/%([^%]+)%/g)) found.add(m[1]);
  else if (Array.isArray(value)) for (const item of value) manifestKeys(item, found);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) manifestKeys(item, found);
  return found;
}

/** The {0}, {name}… placeholders of a message, so a translation cannot lose or invent one. */
const holes = (text: string): string[] => [...text.matchAll(/\{(\d+|[a-z_][a-z0-9_]*)\}/gi)].map((m) => m[1]).sort();

test('every manifest string has an English text and a translation in each language', () => {
  const keys = manifestKeys(pkg.contributes);
  assert.ok(keys.size > 0, 'the manifest has no %key% strings');
  const english = read('package.nls.json');
  for (const key of keys) assert.ok(key in english, `package.nls.json has no "${key}"`);
  for (const locale of LOCALES) {
    const file = `package.nls.${locale}.json`;
    assert.ok(existsSync(join(root, file)), `${file} is missing`);
    const translated = read(file);
    for (const key of keys) assert.ok(key in translated, `${file} has no "${key}"`);
    for (const key of Object.keys(translated)) assert.ok(key in english, `${file} has "${key}", which the English has not`);
  }
});

test('the runtime bundle is declared and every language translates every message', () => {
  assert.equal(pkg.l10n, './l10n');
  const english = read('l10n/bundle.l10n.json');
  assert.ok(Object.keys(english).length > 0);
  for (const locale of LOCALES) {
    const translated = read(`l10n/bundle.l10n.${locale}.json`);
    for (const key of Object.keys(english)) assert.ok(key in translated, `bundle.l10n.${locale}.json has no "${key}"`);
    for (const key of Object.keys(translated)) assert.ok(key in english, `bundle.l10n.${locale}.json has "${key}", which the English has not`);
    for (const [key, text] of Object.entries(translated)) {
      assert.ok(!text.includes('\uFFFD'), `"${key}" of ${locale} has a broken character`);
      assert.deepEqual(holes(text), holes(key), `"${key}" of ${locale} changes the placeholders`);
    }
  }
});

test('a page shows a message in its language, and English when there is no translation', async () => {
  const { t } = await import('../src/webview/i18n.ts');
  (globalThis as any).window = {};
  assert.equal(t('Save'), 'Save', 'no bundle: the English message');
  (globalThis as any).window = { __dbxL10n: { Save: 'Speichern', 'Copied {0} rows': '{0} Zeilen kopiert' } };
  assert.equal(t('Save'), 'Speichern');
  assert.equal(t('Discard'), 'Discard', 'a message the bundle does not have stays English');
  assert.equal(t('Copied {0} rows', 3), '3 Zeilen kopiert');
  assert.equal(t('Copied {0} rows'), '{0} Zeilen kopiert', 'no argument: the placeholder is left alone');
  delete (globalThis as any).window;
});

test('each language really translates, and one without files falls back to English', async () => {
  const { t } = await import('../src/webview/i18n.ts');
  const tried: string[] = [];
  for (const locale of LOCALES) {
    const bundle = read(`l10n/bundle.l10n.${locale}.json`);
    (globalThis as any).window = { __dbxL10n: bundle };
    const shown = t('Cancel');
    tried.push(`${locale}: ${shown}`);
    assert.notEqual(shown, 'Cancel', `${locale} does not translate "Cancel"`);
  }
  // A language DBX has no files for (Portuguese, say) is not guessed from a neighbour: English is used.
  (globalThis as any).window = { __dbxL10n: {} };
  assert.equal(t('Cancel'), 'Cancel');
  delete (globalThis as any).window;
  assert.match(tried.join(', '), /de: Abbrechen/);
  assert.match(tried.join(', '), /ko: 취소/);
});
