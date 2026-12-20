import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILTIN_THEMES } from '../src/theme/builtin.ts';
import { contrast, ensureContrast, mix, parseHex, toHex, withAlpha } from '../src/theme/color.ts';
import { modesOf, paletteCss, paletteVars, parseThemeFile, resolveTheme, TOKENS, type ThemeFile } from '../src/theme/palette.ts';

const MODES = ['dark', 'light'] as const;

test('colors: hex in every form, mixing and contrast', () => {
  assert.deepEqual(parseHex('#fff'), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(parseHex('#1a2b3c'), { r: 26, g: 43, b: 60, a: 1 });
  assert.equal(parseHex('#00000080')?.a.toFixed(2), '0.50');
  for (const bad of ['red', 'rgb(1,2,3)', '#12', '#12345', '#gggggg', 'url(x)', '', '#fff; color: red']) assert.equal(parseHex(bad), undefined, bad);
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
  assert.equal(mix('#102030', '#ffffff', 0), '#102030');
  assert.equal(toHex({ r: 1, g: 2, b: 3, a: 1 }), '#010203');
  assert.equal(withAlpha('#ff0000', 0.5), '#ff000080');
  assert.equal(contrast('#000000', '#ffffff').toFixed(1), '21.0');
  assert.equal(contrast('#777777', '#777777').toFixed(1), '1.0');
});

test('ensureContrast moves a colour only as far as it has to, and leaves a readable one alone', () => {
  assert.equal(ensureContrast('#ffffff', ['#000000'], 4.5, '#ffffff'), '#ffffff');
  const fixed = ensureContrast('#777777', ['#808080'], 4.5, '#000000');
  assert.ok(contrast(fixed, '#808080') >= 4.5, fixed);
  assert.equal(ensureContrast('#777777', ['#808080'], 30, '#000000'), '#000000', 'unreachable: ends on the colour it was heading for');
});

test('there are at least fifteen built-in themes, each with its own name and a usable palette', () => {
  assert.ok(BUILTIN_THEMES.length >= 15, `${BUILTIN_THEMES.length} themes`);
  assert.equal(new Set(BUILTIN_THEMES.map((t) => t.id)).size, BUILTIN_THEMES.length, 'unique ids');
  assert.equal(new Set(BUILTIN_THEMES.map((t) => t.name)).size, BUILTIN_THEMES.length, 'unique names');
  // the picker offers dark and light: the set has to have both kinds, and some themes with a single mode
  assert.ok(BUILTIN_THEMES.filter((t) => modesOf(t.file).length === 2).length >= 10, 'themes with both modes');
  assert.ok(BUILTIN_THEMES.some((t) => modesOf(t.file).length === 1), 'a theme with one mode');
  for (const t of BUILTIN_THEMES) {
    assert.match(t.id, /^[a-z0-9-]+$/, t.id);
    const parsed = parseThemeFile(JSON.parse(JSON.stringify(t.file)));
    assert.ok(parsed.file, `${t.id} parses`);
    assert.deepEqual(parsed.problems, [], t.id);
  }
});

test('the matrix and zenburn are gone', () => {
  const ids = BUILTIN_THEMES.map((t) => t.id);
  assert.ok(!ids.includes('matrix'), 'matrix is still built in');
  assert.ok(!ids.includes('zenburn'), 'zenburn is still built in');
});

test('no built-in theme needs a colour moved to be readable, in either mode', () => {
  for (const t of BUILTIN_THEMES) {
    for (const mode of MODES) {
      const { palette: p, notes } = resolveTheme(t.file, mode);
      assert.deepEqual(notes, [], `${t.id}/${mode}`);
      const label = `${t.id}/${mode}`;
      for (const surface of [p.background, p.backgroundPanel, p.backgroundElement]) {
        assert.ok(contrast(p.text, surface) >= 4.5, `${label} text on ${surface}`);
        assert.ok(contrast(p.textMuted, surface) >= 4.5, `${label} muted text on ${surface}`);
      }
      for (const role of ['primary', 'error', 'warning', 'success', 'info'] as const) {
        assert.ok(contrast(p[role], p.background) >= 4.5, `${label} ${role} on the background`);
        assert.ok(contrast(p[role], p.backgroundPanel) >= 4.5, `${label} ${role} on the panel`);
      }
      assert.ok(contrast(p.onPrimary, p.primary) >= 4.5, `${label} button text`);
      assert.ok(contrast(p.onAccent, p.accent) >= 4.5, `${label} badge text`);
      assert.ok(contrast(p.text, p.selection) >= 4.5, `${label} text on a selected row`);
      assert.ok(contrast(p.text, p.hover) >= 4.5, `${label} text on a hovered row`);
      assert.ok(contrast(p.text, p.diffAddedBg) >= 4.5 && contrast(p.text, p.diffRemovedBg) >= 4.5, `${label} text on new and deleted rows`);
      assert.ok(contrast(p.border, p.background) >= 1.15, `${label} the borders can be seen`);
      // the palette's mode says what the background is like; a theme with one mode is that mode in both
      const has = modesOf(t.file).includes(mode);
      assert.equal(p.mode, has ? mode : mode === 'dark' ? 'light' : 'dark', `${label} mode`);
      assert.equal(p.mode === 'dark', contrast(p.background, '#000000') < contrast(p.background, '#ffffff'), `${label} is ${p.mode}`);
    }
  }
});

test('a theme file: names, references, pairs of colours and what is left out', () => {
  const { file, problems } = parseThemeFile({
    name: ' Mine ',
    defs: { ink: '#101010', paper: { dark: '#202020', light: '#fafafa' }, alias: 'ink' },
    theme: { background: 'paper', text: { dark: '#f0f0f0', light: 'alias' }, primary: '#3366ff', error: { dark: '#ff7777' } },
  });
  assert.deepEqual(problems, []);
  assert.ok(file);
  assert.equal(file.name, 'Mine');
  const dark = resolveTheme(file, 'dark').palette;
  const light = resolveTheme(file, 'light').palette;
  assert.equal(dark.background, '#202020');
  assert.equal(light.background, '#fafafa');
  assert.equal(dark.text, '#f0f0f0');
  assert.equal(light.text, '#101010', 'a reference to a reference');
  assert.equal(dark.error, '#ff7777');
  // a colour with one mode is used for both, and moved when the other mode cannot read it
  assert.ok(contrast(light.error, light.background) >= 4.5);
  assert.notEqual(light.error, '#f87171', 'not the default: the file gave one');
  // what the file leaves out is made from what it gives
  for (const p of [dark, light]) {
    for (const token of TOKENS) assert.match(p[token], /^#[0-9a-f]{6}$/, token);
  }
  assert.deepEqual(modesOf(file), ['dark', 'light']);
});

test('a theme file that is wrong says what, and one that cannot be used is refused', () => {
  assert.ok(parseThemeFile('text').problems[0]);
  assert.equal(parseThemeFile({ theme: { background: '#000000', text: '#ffffff' } }).file, undefined, 'primary is required');
  assert.match(parseThemeFile({ theme: { background: '#000000' } }).problems.join(), /text, primary are required/);
  const parsed = parseThemeFile({ theme: { background: '#000000', text: '#ffffff', primary: '#3366ff', sparkle: '#ff00ff', error: 7, info: { dark: 3 } } });
  assert.ok(parsed.file, 'what is wrong in an optional colour does not take the file down');
  assert.equal(parsed.problems.length, 4, parsed.problems.join(' | '));
  assert.match(parsed.problems.join('\n'), /sparkle/);
  assert.equal(modesOf({ defs: {}, theme: { background: '#000', text: '#fff', primary: '#00f' } } as ThemeFile).length, 2, 'plain colours serve both modes');
  assert.deepEqual(modesOf({ defs: {}, theme: { background: { dark: '#000' }, text: { dark: '#fff' }, primary: { dark: '#00f' } } }), ['dark']);
});

test('colours that are not safe or not usable are ignored with a note: only opaque hex reaches the stylesheet', () => {
  const file: ThemeFile = {
    defs: { loop1: 'loop2', loop2: 'loop1', deep: 'a', a: 'b', b: 'c', c: 'd', d: 'e', e: 'f', f: 'g', g: 'h', h: '#abcdef' },
    theme: {
      background: '#101010',
      text: '#eeeeee',
      primary: '#4488ff',
      error: 'red',
      warning: 'loop1',
      success: 'expression(alert(1))',
      info: '#12345678',
      accent: 'deep',
      secondary: 'url(https://x/y)',
    },
  };
  const { palette, notes } = resolveTheme(file, 'dark');
  assert.equal(notes.length, 6, notes.join(' | '));
  const css = paletteCss(palette);
  const body = css.split('\n')[1]!;
  assert.match(css.split('\n')[0]!, /^:root\{color-scheme:dark\}$/);
  assert.match(body, /^body\{(--vscode-[A-Za-z-]+:#[0-9a-f]{6}(?:[0-9a-f]{2})?;)+\}$/, 'only names, hex colours and punctuation');
  // (a colour called red would be a value, `:red;`; the name of a variable, `--vscode-charts-red`, is not one)
  assert.ok(!/:\s*red\b/.test(css) && !css.includes('url') && !css.includes('expression') && !css.includes('loop'));
  assert.equal(palette.error, '#f87171', 'the default for dark');
});

test('a colour that cannot be read is moved, and the note says so', () => {
  const file: ThemeFile = { defs: {}, theme: { background: '#ffffff', text: '#aaaaaa', primary: '#ffee00', textMuted: '#cccccc' } };
  const { palette, notes } = resolveTheme(file, 'light');
  assert.ok(notes.some((n) => n.startsWith('text:')));
  assert.ok(notes.some((n) => n.startsWith('primary:')));
  assert.ok(notes.some((n) => n.startsWith('textMuted:')));
  assert.ok(contrast(palette.text, palette.background) >= 4.5);
  assert.ok(contrast(palette.primary, palette.background) >= 4.5);
  assert.ok(contrast(palette.textMuted, palette.background) >= 4.5);
});

test('the stylesheet follows the palette and states the mode', () => {
  const dark = resolveTheme(BUILTIN_THEMES[0]!.file, 'dark').palette;
  const light = resolveTheme(BUILTIN_THEMES[0]!.file, 'light').palette;
  assert.match(paletteCss(dark), /color-scheme:dark/);
  assert.match(paletteCss(light), /color-scheme:light/);
  assert.match(paletteCss(dark), new RegExp(`--vscode-editor-background:${dark.background};`));
  assert.notEqual(paletteCss(dark), paletteCss(light));
  const names = paletteVars(dark).map(([name]) => name);
  assert.equal(new Set(names).size, names.length, 'no variable twice');
});

// Every colour the pages read from the editor has to be one a theme sets, or the page would be half in the theme and half not.
test('a theme sets every --vscode colour the pages use', () => {
  const root = join(import.meta.dirname, '..', 'src', 'webview');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (/\.(css|ts)$/.test(entry.name)) files.push(join(dir, entry.name));
    }
  };
  walk(root);
  const used = new Set<string>();
  for (const file of files) for (const m of readFileSync(file, 'utf8').matchAll(/var\(--vscode-([A-Za-z-]+)/g)) used.add(m[1]!);
  assert.ok(used.size > 30, `found ${used.size} variables`);
  // fonts and sizes are the editor's, and the high contrast colours are not themed at all (a theme gives way to a high contrast one)
  const notColours = new Set(['font-family', 'font-size', 'editor-font-family', 'editor-font-size', 'contrastActiveBorder']);
  const themed = new Set(paletteVars(resolveTheme(BUILTIN_THEMES[0]!.file, 'dark').palette).map(([name]) => name));
  const missing = [...used].filter((name) => !notColours.has(name) && !themed.has(name));
  assert.deepEqual(missing, [], `colours the pages use that a theme does not set: ${missing.join(', ')}`);
  for (const name of notColours) assert.ok(used.has(name) || name === 'contrastActiveBorder', `${name} is not used any more: take it off the list`);
});
