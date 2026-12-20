import { WorkerClient } from '../src/core/workerClient.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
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

// ---- the code and the bundles stay in step ----------------------------------------------------------------

/** The TypeScript sources, without the test-only ones (src/test) or the benchmark pages (src/spike). */
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== 'test' && entry !== 'spike') sources(path, out);
    } else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

const unescapeLit = (s: string): string => s.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
const singleQuoted = (expr: string): string[] => [...expr.matchAll(/'((?:\\.|[^'\\\n])*)'/g)].map((m) => unescapeLit(m[1]));

/** The text between the opening parenthesis at `open` and its partner. */
function balanced(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1, open + 4000);
}

/** Splits call arguments at the top-level commas (quotes and nested brackets respected). */
function argsOf(inner: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) {
      cur += c;
      if (c === quote && inner[i - 1] !== '\\') quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; cur += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Every English text the code hands to a translation helper: the keys the bundles must contain.
 * t() in the pages, vscode.l10n.t() in the extension, the boxes (showError/Warning/Info), the toolbar helpers
 * (tool/btn) and the labels, descriptions, titles and prompts that showPick/showInput translate.
 */
function translationKeys(): Map<string, string> {
  const found = new Map<string, string>();
  // Files whose text is not UI: what the MCP tools tell the model, completions and engine names. The worker's messages are UI: they are shown when something fails.
  const skip = (path: string): boolean =>
    /[\\/]mcp[\\/]core\.ts$/.test(path) || /[\\/]intellisense[\\/]/.test(path) || /[\\/]sql[\\/]dialect\.ts$/.test(path);
  const keep = (lit: string, where: string): void => {
    if (!/[A-Za-z]{2,}/.test(lit)) return;
    if (/^[a-z0-9_.-]+$/.test(lit)) return;
    if (/^:[a-z]+:$/.test(lit)) return;
    if (/^(ex-button|st-btn)\b/.test(lit)) return;
    if (!found.has(lit)) found.set(lit, where);
  };
  for (const file of sources(join(root, 'src'))) {
    if (skip(file)) continue;
    const text = readFileSync(file, 'utf8');
    const where = file.slice(root.length + 1);
    for (const re of [/\bvscode\.l10n\.t\(/g, /\btr\(/g, /(?<![\w.$])t\(/g]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const args = argsOf(balanced(text, m.index + m[0].length - 1));
        for (const lit of singleQuoted(args[0] ?? '')) keep(lit, where);
      }
    }
    {
      const re = /\bshow(?:Error|Warning|Info)\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        for (const arg of argsOf(balanced(text, m.index + m[0].length - 1))) {
          const detail = /detail:\s*'((?:\\.|[^'\\\n])*)'/.exec(arg);
          if (detail) keep(unescapeLit(detail[1]), where);
          if (/^'(?:\\.|[^'\\\n])*'$/.test(arg)) keep(unescapeLit(arg.slice(1, -1)), where);
        }
      }
    }
    {
      const re = /\btool\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const args = argsOf(balanced(text, m.index + 4));
        for (const a of [args[1] ?? '', args[2] ?? '']) for (const lit of singleQuoted(a)) keep(lit, where);
      }
    }
    {
      const re = /\b(?:documents\.pick|pick(?:Connection|Entries|Mongo|Redis))\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const args = argsOf(balanced(text, m.index + m[0].length - 1));
        for (const a of args) for (const lit of singleQuoted(a)) keep(lit, where);
      }
    }
    {
      const re = /\bbtn\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const args = argsOf(balanced(text, m.index + 3));
        for (const lit of singleQuoted(args[0] ?? '')) keep(lit, where);
      }
    }
    if (!/[\\/]webview[\\/]/.test(file)) {
      const re = /\b(?:label|description|title|placeHolder|placeholder|prompt|help|blurb|detail)\s*:\s*'((?:\\.|[^'\\\n])*)'/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) keep(unescapeLit(m[1]), where);
    }
  }
  return found;
}

test('every text the code translates exists in the English bundle', () => {
  const english = read('l10n/bundle.l10n.json');
  const missing = [...translationKeys()].filter(([key]) => !(key in english)).map(([key, where]) => `${where}: ${JSON.stringify(key)}`);
  assert.deepEqual(missing, [], `not in l10n/bundle.l10n.json:\n${missing.join('\n')}`);
});

test('host strings go through tr, so the dbx.language choice is never bypassed by vscode.l10n.t', () => {
  const bad: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    const rel = file.slice(root.length + 1);
    if (/^src[\\/]core[\\/]language\.ts$/.test(rel) || /[\\/](test|spike)[\\/]/.test(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (/vscode\.l10n\.t\s*\(/.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(bad, [], `vscode.l10n.t outside src/core/language.ts ignores dbx.language:\n${bad.join('\n')}`);
});

test('every English bundle key is used by the source (no dead translations)', () => {
  const english = read('l10n/bundle.l10n.json');
  const norm = (s: string): string => s.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const all = sources(join(root, 'src')).map((f) => norm(readFileSync(f, 'utf8'))).join('\n');
  const unused = Object.keys(english).filter((key) => !all.includes(key));
  assert.deepEqual(unused, [], `unused keys in l10n/bundle.l10n.json:\n${unused.join('\n')}`);
});

test('no visible text in a page is written without t()', () => {
  const bad: string[] = [];
  for (const file of sources(join(root, 'src', 'webview'))) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const patterns = [
        /\bel\('[^']*',\s*'[^']*',\s*'[A-Za-z][^']*'\)/,
        /\.(?:placeholder|title)\s*=\s*'[A-Za-z][^']{2,}'/,
        /\.textContent\s*=\s*'[A-Za-z][^']{2,}'/,
        /setAttribute\(\s*'(?:aria-label|title|placeholder)'\s*,\s*'[A-Za-z][^']{2,}'/,
      ];
      if (patterns.some((re) => re.test(line))) bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${line.trim().slice(0, 110)}`);
    });
  }
  assert.deepEqual(bad, [], `hardcoded page text (wrap it in t()):\n${bad.join('\n')}`);
});
test('the wizard and its option files translate every text they show', () => {
  const files = ['src/ui/wizard.ts', 'src/ui/advancedOptions.ts', 'src/ui/redisWizard.ts', 'src/ui/mongoWizard.ts'];
  const english = read('l10n/bundle.l10n.json');
  const technical = (s: string): boolean => !/\s/.test(s) && (/^[a-z][A-Za-z0-9_.-]*$/.test(s) || /^[A-Z_]+$/.test(s) || /^[~.]{0,2}[\\/]/.test(s) || /^[a-z]+([A-Z][a-z]+)+$/.test(s)) || /^(-?\d+|#?\w+)$/.test(s);
  const missing: string[] = [];
  for (const file of files) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*|import\b)/.test(line)) return;
      for (const m of line.matchAll(/'((?:\\.|[^'\\\n])*)'/g)) {
        const lit = unescapeLit(m[1]);
        if (!/[A-Za-z]{2,}/.test(lit) || lit in english || technical(lit)) continue;
        missing.push(`${file}:${i + 1}: ${JSON.stringify(lit)}`);
      }
    });
  }
  assert.deepEqual(missing, [], `text the wizard shows has no translation key:\n${missing.join('\n')}`);
});

/** The literal text of a template: the `${…}` expressions are left out (their braces balanced). */
function templateText(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '$' && body[i + 1] === '{') {
      let depth = 1;
      i += 2;
      while (i < body.length && depth > 0) {
        if (body[i] === '{') depth++;
        else if (body[i] === '}') depth--;
        i++;
      }
      i--;
      continue;
    }
    out += body[i];
  }
  return out;
}

const skipCode = (p: string): boolean => /[\\/](mcp[\\/]core\.ts|intellisense[\\/]|sql[\\/]dialect\.ts|webview[\\/]table[\\/]testHooks\.ts)/.test(p) || /[\\/](test|spike)[\\/]/.test(p);

test('no visible template is hard-coded in a text property', () => {
  const bad: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const m = /\b(title|prompt|placeHolder|placeholder|label|description|detail|message|tooltip|textContent)\b\s*(?::|=)\s*`([^`]*)`/.exec(line);
      if (!m) return;
      const staticText = templateText(m[2]);
      if (!/[A-Za-z]{3,}/.test(staticText)) return;
      if (/l10n\.t\(|\btr\(|\bt\(/.test(line)) return;
      bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(bad, [], `template text without t()/l10n.t():\n${bad.join('\n')}`);
});

test('no quick input gets a visible literal without a translation helper', () => {
  const english = read('l10n/bundle.l10n.json');
  const bad: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file) || /[\\/]webview[\\/]/.test(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const m = /\b(title|prompt|placeHolder|placeholder)\s*:\s*'((?:\\.|[^'\\\n])*)'/.exec(line);
      if (!m) return;
      const lit = unescapeLit(m[2]);
      if (!/[A-Za-z]{2,}/.test(lit)) return;
      if (/^[~.]{0,2}[\\/]/.test(lit)) return;
      if (/l10n\.t\(|\btr\(|\bt\(/.test(line)) return;
      // The quick input builders and the wizard's prompter translate their own literals (the key is the text).
      if (lit in english && (/[\\/]src[\\/]ui[\\/]/.test(file) || /prompter|\.text\(|\.pick\(/.test(line))) return;
      bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${JSON.stringify(lit.slice(0, 80))}`);
    });
  }
  assert.deepEqual(bad, [], `quick input texts sent without vscode.l10n.t() or a key:\n${bad.join('\n')}`);
});


/** Literal text of a template, with its ${…} expressions left out. */
const textOfTemplate = (body: string): string => templateText(body);

test('texts passed to UI list builders (notes, steps, problems, risks, errors) are translation keys', () => {
  const english = read('l10n/bundle.l10n.json');
  const bad: string[] = [];
  const sqlLike = (s: string): boolean => s === 'MS_Description' || /^(PRAGMA|SELECT|ALTER|CREATE|DROP|INSERT|UPDATE|DELETE|COMMENT|EXEC|BEGIN|COMMIT|ROLLBACK)\b/i.test(s.trim()) || /^[A-Z0-9_\s.'"(),=;<>-]+$/.test(s.trim());
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file) || /[\\/]webview[\\/]/.test(file) || /[\\/]mcp[\\/]core\.ts$/.test(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (!/\.(?:add|problems\.push|risks\.push|errors\.push|notes\.push|steps\.push)\(|\bproblems\.push\(|\brisks\.push\(|\berrors\.push\(|\bmodify\(/.test(line)) return;
      if (/l10n\.t\(|\btr\(|\bt\(/.test(line)) {
        // any literal on the line outside tr()/t() is still suspicious; the tr() arguments are checked by the key test
      }
      const literals: string[] = [];
      for (const m of line.matchAll(/'((?:\\.|[^'\\\n])*)'/g)) literals.push(unescapeLit(m[1]));
      for (const m of line.matchAll(/`([^`]*)`/g)) literals.push(textOfTemplate(m[1]));
      for (const lit of literals) {
        if (!/[A-Za-z]{3,}/.test(lit) || lit in english || sqlLike(lit)) continue;
        if (/^[A-Za-z_$][\w$]*$/.test(lit)) continue;
        if (/^[A-Za-z_$][\w$]*$/.test(lit)) continue;
        if (/^[a-z0-9_.$/-]+$/.test(lit)) continue;
        bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${JSON.stringify(lit.slice(0, 90))}`);
      }
    });
  }
  assert.deepEqual(bad, [], `visible texts handed to a list builder without a translation key:\n${bad.join('\n')}`);
});

test('error messages thrown in the host and the worker are translation keys', () => {
  const english = read('l10n/bundle.l10n.json');
  const bad: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file) || /[\\/]webview[\\/]/.test(file) || /[\\/]mcp[\\/]core\.ts$/.test(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const at = line.indexOf('throw new Error(');
      if (at < 0) return;
      const rest = line.slice(at);
      const literals: string[] = [];
      for (const m of rest.matchAll(/'((?:\\.|[^'\\\n])*)'/g)) literals.push(unescapeLit(m[1]));
      for (const m of rest.matchAll(/`([^`]*)`/g)) literals.push(textOfTemplate(m[1]));
      for (const lit of literals) {
        if (!/[A-Za-z]{3,}/.test(lit) || lit in english) continue;
        if (/^[A-Za-z_$][\w$]*$/.test(lit)) continue;
        if (/^[A-Za-z_$][\w$]*$/.test(lit)) continue;
        if (/^[a-z0-9_.$/-]+$/.test(lit)) continue;
        bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${JSON.stringify(lit.slice(0, 90))}`);
      }
    });
  }
  assert.deepEqual(bad, [], `error messages thrown without a translation key:\n${bad.join('\n')}`);
});

test('validation messages written in the host are translation keys', () => {
  const english = read('l10n/bundle.l10n.json');
  const bad: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file) || /[\\/]webview[\\/]/.test(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/validateInput\s*:/.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      const region = lines.slice(i, i + 6).join('\n');
      for (const m of region.matchAll(/'((?:\\.|[^'\\\n])*)'/g)) {
        const lit = unescapeLit(m[1]);
        if (!/[A-Za-z]{2,}/.test(lit) || lit in english) continue;
        // identifiers, values compared with, and paths are not messages
        if (!/\s/.test(lit) && (/^[a-z][A-Za-z0-9_.-]*$/.test(lit) || /^[A-Za-z_.]+$/.test(lit))) continue;
        if (/^[~.]{0,2}[\\/]/.test(lit)) continue;
        if (/l10n\.t\(|\btr\(|\bt\(/.test(line)) continue;
        bad.push(`${file.slice(root.length + 1)}:${i + 1}: ${JSON.stringify(lit.slice(0, 90))}`);
      }
    });
  }
  assert.deepEqual(bad, [], `validation texts without a key or l10n.t():\n${bad.join('\n')}`);
});

test('texts passed to confirmations and message boxes are translation keys', () => {
  const english = read('l10n/bundle.l10n.json');
  const bad: string[] = [];
  const calls = [/\bconfirm\s*\(/g, /\bconfirmWrite\s*\(/g, /\bshow(?:Error|Warning|Info)\s*\(/g];
  const notText = (s: string): boolean => !/[A-Za-z]{2,}/.test(s) || /^[a-z][A-Za-z0-9_.-]*$/.test(s) || /^(Open|Show in Folder|Continue|Make the Table)$/.test(s) || /^(db|admin|write|dangerous|heavy)$/.test(s);
  for (const file of sources(join(root, 'src'))) {
    if (skipCode(file) || /[\\/]webview[\\/]/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const re of calls) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const lineAt = text.slice(0, m.index).split('\n').length;
        const raw = balanced(text, m.index + m[0].length - 1);
        const args = argsOf(raw);
        for (const arg of args) {
          const trimmed = arg.trim();
          const single = /^'((?:\\.|[^'\\\n])*)'$/.exec(trimmed);
          if (single) {
            const lit = unescapeLit(single[1]);
            if (notText(lit) || lit in english) continue;
            bad.push(`${file.slice(root.length + 1)}:${lineAt}: ${JSON.stringify(lit.slice(0, 90))}`);
            continue;
          }
          const rawTemplate = /^`([^`]*)`$/.exec(trimmed);
          if (rawTemplate && /[A-Za-z]{3,}/.test(templateText(rawTemplate[1])) && !notText(templateText(rawTemplate[1]))) {
            bad.push(`${file.slice(root.length + 1)}:${lineAt}: raw template ${JSON.stringify(templateText(rawTemplate[1]).slice(0, 90))}`);
          }
        }
      }
    }
  }
  assert.deepEqual(bad, [], `texts in confirmations or message boxes without a translation key:\n${bad.join('\n')}`);
});

test('the worker translates with the bundle it is given, and the client hands it over', async () => {
  const { bundleTranslator, setBundle, getBundle } = await import('../src/shared/translate.ts');
  const translate = bundleTranslator({ 'Hello {0}': 'Hola {0}', Plain: 'Plano' });
  assert.equal(translate('Hello {0}', 'mundo'), 'Hola mundo');
  assert.equal(translate('Plain'), 'Plano');
  assert.equal(translate('Untranslated {0}', 3), 'Untranslated 3', 'a key without a translation keeps English and fills its placeholders');
  setBundle({ 'Hello {0}': 'Hola {0}' });
  assert.deepEqual(getBundle(), { 'Hello {0}': 'Hola {0}' });
  setBundle(undefined);
  assert.equal(getBundle(), undefined);

  const dir = await mkdtemp(join(tmpdir(), 'dbx-l10n-'));
  const workerPath = join(dir, 'worker.cjs');
  await writeFile(workerPath, `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.on('message', (message) => {
      parentPort.postMessage({ id: message.id, ok: true, result: workerData && workerData.l10n ? workerData.l10n['Hello {0}'] : 'none' });
    });
  `);
  const client = new WorkerClient(workerPath, () => {}, undefined, { 'Hello {0}': 'Hola {0}' });
  try {
    const answer = await (client.call as (type: string, params: Record<string, unknown>) => Promise<string>)('listConnections', {});
    assert.equal(answer, 'Hola {0}');
  } finally {
    await client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('every text in the settings catalogue exists in the English bundle', async () => {
  const english = read('l10n/bundle.l10n.json');
  const { SETTING_SECTIONS, SETTINGS_CATALOG } = await import('../src/settings/catalog.ts');
  const missing: string[] = [];
  const check = (text: string, where: string): void => { if (!(text in english)) missing.push(`${where}: ${JSON.stringify(text)}`); };
  for (const section of SETTING_SECTIONS) { check(section.label, section.id); check(section.blurb, section.id); }
  for (const def of SETTINGS_CATALOG) {
    check(def.label, def.key);
    check(def.help, def.key);
    if (def.unit !== undefined) check(def.unit, def.key);
    for (const option of def.options ?? []) check(option.label, def.key);
  }
  assert.deepEqual(missing, [], `settings catalogue texts without an English key (the settings page translates them with t()):\n${missing.join('\n')}`);
});
