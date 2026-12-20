import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { languageBundleFile, loadLanguageBundle } from '../src/core/languageBundle.ts';
import { DEFAULT_LANGUAGE, isLanguageSetting, LANGUAGES, normalizeLanguage } from '../src/shared/language.ts';
import { bundleTranslator, getBundle, getLocale, setBundle, setLocale, setTranslator, tr } from '../src/shared/translate.ts';

const root = join(import.meta.dirname, '..');
const read = (file: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, file), 'utf8')) as Record<string, unknown>;
const english = read('l10n/bundle.l10n.json');
const esSeed = read('l10n/bundle.l10n.es.json');
const placeholderKey = Object.keys(english).find((key) => key.includes('{0}') && typeof esSeed[key] === 'string' && (esSeed[key] as string).includes('{0}'))!;

test('the language choices are auto, English and every translated locale', () => {
  assert.deepEqual([...LANGUAGES], ['auto', 'en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'ru', 'zh-cn']);
  assert.equal(DEFAULT_LANGUAGE, 'auto');
  assert.equal(isLanguageSetting('auto'), true);
  assert.equal(isLanguageSetting('es'), true);
  assert.equal(isLanguageSetting('en'), true);
  assert.equal(isLanguageSetting('pt'), false);
  assert.equal(isLanguageSetting(''), false);
  assert.equal(isLanguageSetting(undefined), false);
  assert.equal(normalizeLanguage(undefined), 'auto');
  assert.equal(normalizeLanguage('de'), 'de');
  assert.equal(normalizeLanguage('xx'), 'auto');
});

test('auto and English need no file; every other language has its complete bundle next to the English one', () => {
  assert.equal(languageBundleFile('auto'), undefined);
  assert.equal(languageBundleFile('en'), undefined);
  assert.equal(languageBundleFile('es'), 'bundle.l10n.es.json');
  assert.equal(loadLanguageBundle(root, 'auto'), undefined);
  assert.equal(loadLanguageBundle(root, 'en'), undefined);
  assert.equal(loadLanguageBundle(join(root, 'no-such-extension'), 'es'), undefined);

  for (const locale of LANGUAGES) {
    if (locale === 'auto' || locale === 'en') continue;
    const file = join(root, 'l10n', languageBundleFile(locale)!);
    assert.ok(existsSync(file), `missing ${file}`);
    const stored = read(`l10n/bundle.l10n.${locale}.json`);
    const loaded = loadLanguageBundle(root, locale);
    assert.ok(loaded, `could not load ${locale}`);
    assert.deepEqual(new Set(Object.keys(loaded)), new Set(Object.keys(english)), `${locale} does not have the same keys as English`);
    const translate = bundleTranslator(loaded);
    assert.equal(translate('Cancel'), stored['Cancel']);
    assert.notEqual(translate('Cancel'), 'Cancel');
    const withArgument = Object.keys(english).find((key) => key.includes('{0}'));
    assert.ok(withArgument, 'no placeholder key to check');
    assert.equal(translate(withArgument!, 7), String(stored[withArgument!]).replaceAll('{0}', '7'));
    assert.equal(translate('A key that has no translation'), 'A key that has no translation');
  }
});

test('the active translator, bundle and locale can be switched and restored', () => {
  const previousBundle = getBundle();
  const previousLocale = getLocale();
  try {
    setTranslator(bundleTranslator({ Cancel: 'Cancelar', 'Copied {0} rows': 'Se copiaron {0} filas' }));
    setBundle({ Cancel: 'Cancelar' });
    setLocale('es');
    assert.equal(tr('Cancel'), 'Cancelar');
    assert.equal(tr('Copied {0} rows', 3), 'Se copiaron 3 filas');
    assert.equal(tr('Unknown key'), 'Unknown key');
    assert.equal(getBundle()?.Cancel, 'Cancelar');
    assert.equal(getLocale(), 'es');
  } finally {
    setTranslator(bundleTranslator(previousBundle));
    setBundle(previousBundle);
    setLocale(previousLocale);
  }
});

// A tiny virtual vscode module: the language host only reads the configuration, l10n and env namespaces.
const vscodeUrl = 'data:text/javascript,' + encodeURIComponent(`
  const vscode = () => globalThis.__dbxVscode;
  export const workspace = { getConfiguration: (...args) => vscode().workspace.getConfiguration(...args) };
  export const env = new Proxy({}, { get: (_target, key) => vscode().env[key] });
  export const l10n = {
    t: (...args) => vscode().l10n.t(...args),
    get bundle() { return vscode().l10n.bundle; },
  };
  export const Uri = {
    joinPath: (base, ...parts) => ({ path: [...String(base.path).split('/'), ...parts].join('/') }),
  };
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const fill = (message: string, args: unknown[]): string =>
  args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (whole, index: string) => (Number(index) < args.length ? String(args[Number(index)]) : whole));

test('applyLanguage switches the host translator between auto, explicit bundles and English', async () => {
  const state = { setting: 'auto', language: 'de', bundle: { Cancel: 'Abbrechen' } as Record<string, unknown>, autoCalls: 0 };
  (globalThis as any).__dbxVscode = {
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => state.setting ?? fallback }) },
    env: new Proxy({}, { get: (_target, key) => (key === 'language' ? state.language : undefined) }),
    l10n: {
      t: (message: string, ...args: unknown[]) => { state.autoCalls++; return fill(message, args); },
      get bundle() { return state.bundle; },
    },
  };
  const { applyLanguage, languageSetting } = await import('../src/core/language.ts');
  const previous = getBundle();
  const previousLocale = getLocale();
  try {
    // auto: VS Code's l10n.t and bundle are used, and the locale is VS Code's language.
    assert.equal(languageSetting(), 'auto');
    const auto = applyLanguage(root);
    assert.equal(auto.setting, 'auto');
    assert.deepEqual(auto.bundle, { Cancel: 'Abbrechen' });
    assert.equal(auto.locale, 'de');
    assert.equal(tr('Cancel'), 'Cancel');
    assert.ok(state.autoCalls > 0, 'auto did not use vscode.l10n.t');
    assert.equal(getBundle()?.Cancel, 'Abbrechen');
    assert.equal(getLocale(), 'de');

    // Choosing a language uses the shipped bundle for host strings and passes it to pages/workers.
    const es = applyLanguage(root, 'es');
    const esBundle = read('l10n/bundle.l10n.es.json');
    assert.equal(es.setting, 'es');
    assert.equal(es.locale, 'es');
    assert.equal(es.bundle?.Cancel, esBundle.Cancel);
    assert.equal(tr('Cancel'), esBundle.Cancel);
    assert.equal(tr(placeholderKey, 3), String(esBundle[placeholderKey]).replaceAll('{0}', '3'));
    assert.equal(getBundle()?.Cancel, esBundle.Cancel);
    assert.equal(getLocale(), 'es');
    const callsBefore = state.autoCalls;
    tr('Cancel');
    assert.equal(state.autoCalls, callsBefore, 'an explicit language must not call vscode.l10n.t');

    // Explicit English ignores VS Code's display language and uses the keys themselves.
    const en = applyLanguage(root, 'en');
    assert.equal(en.setting, 'en');
    assert.equal(en.locale, 'en');
    assert.equal(en.bundle, undefined);
    assert.equal(tr('Cancel'), 'Cancel');
    assert.equal(tr(placeholderKey, 4), placeholderKey.replaceAll('{0}', '4'));
    assert.equal(getBundle(), undefined);
    assert.equal(getLocale(), 'en');

    // A value that is not one of the choices falls back to auto.
    state.setting = 'pt-BR';
    assert.equal(languageSetting(), 'auto');
  } finally {
    setTranslator(bundleTranslator(previous));
    setBundle(previous);
    setLocale(previousLocale);
    delete (globalThis as any).__dbxVscode;
  }
});

test('viewerHtml injects the active bundle, locale and translated title into a page', async () => {
  const state = { setting: 'es', language: 'en', bundle: undefined as Record<string, unknown> | undefined };
  (globalThis as any).__dbxVscode = {
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => state.setting ?? fallback }) },
    env: new Proxy({}, { get: (_target, key) => (key === 'language' ? state.language : undefined) }),
    l10n: { t: (message: string, ...args: unknown[]) => fill(message, args), get bundle() { return state.bundle; } },
    Uri: { joinPath: (base: { path?: string }, ...parts: string[]) => ({ path: [base?.path ?? '', ...parts].join('/') }) },
  };
  const { applyLanguage } = await import('../src/core/language.ts');
  const { viewerHtml } = await import('../src/table/html.ts');
  const previous = getBundle();
  const previousLocale = getLocale();
  const esBundle = read('l10n/bundle.l10n.es.json');
  try {
    applyLanguage(root, 'es');
    const webview = { cspSource: 'vscode-webview:', asWebviewUri: (uri: { path: string }) => ({ toString: () => `webview://${uri.path}` }) };
    const html = viewerHtml(webview as any, { path: 'root' } as any, 'settings', 'DBX Settings');
    assert.match(html, /<html lang="es">/);
    assert.ok(html.includes(`<title>${String(esBundle['DBX Settings'])}</title>`));
    assert.ok(html.includes('window.__dbxL10n = {'));
    assert.ok(html.includes(JSON.stringify(esBundle.Cancel)));

    // The bundle stays JSON and a translation cannot close the script tag.
    setBundle({ Cancel: '</script><script>alert(1)</script>' });
    const escaped = viewerHtml(webview as any, { path: 'root' } as any, 'settings', 'DBX Settings');
    assert.ok(!escaped.includes('</script><script>'), 'a translation closed the script tag');
    assert.ok(escaped.includes('\\u003c/script>'));
  } finally {
    setTranslator(bundleTranslator(previous));
    setBundle(previous);
    setLocale(previousLocale);
    delete (globalThis as any).__dbxVscode;
  }
});
