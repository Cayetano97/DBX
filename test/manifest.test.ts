import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// The manifest is a contract: every command, view and setting it declares must exist in the code, and every
// registration in the code must be declared. A typo here breaks a menu silently: VS Code shows nothing and
// nothing fails. These checks run with the unit tests, so they guard every pull request, unlike the
// in-host suites (src/test/phase*), which only spot-check a few commands (`commands.includes(id)` in phase8).

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string }[];
    views?: Record<string, { id: string }[]>;
    customEditors?: { viewType: string }[];
    configuration: { properties: Record<string, unknown> };
    menus?: unknown;
    keybindings?: { when?: string }[];
  };
};

/** Source files that ship in the extension host bundle (the in-host suites and the spike do not register product surface). */
const hostFiles = (): { path: string; text: string }[] =>
  readdirSync(join(root, 'src'), { recursive: true })
    .filter((name): name is string => typeof name === 'string' && name.endsWith('.ts'))
    // Windows reports paths with backslashes: normalize before matching or comparing.
    .map((name) => ({ path: name.replaceAll('\\', '/'), text: readFileSync(join(root, 'src', name), 'utf8') }))
    .filter((f) => !f.path.startsWith('test/') && !f.path.startsWith('spike/'));

const files = hostFiles();
const allText = files.map((f) => f.text).join('\n');
const literals = new Set<string>();
for (const m of allText.matchAll(/['"]((?:dbx\.)[A-Za-z][A-Za-z0-9.]*)['"]/g)) literals.add(m[1]);

test('every contributed command is registered', () => {
  // src/ddl/index.ts registers `dbx.script.<kind>` from its SCRIPTS table instead of literals.
  const ddl = files.find((f) => f.path === 'ddl/index.ts');
  assert.ok(ddl, 'src/ddl/index.ts not found');
  const kinds = /const SCRIPTS[^=]*=\s*\[([^\]]+)\]/.exec(ddl.text)?.[1].match(/'([a-z]+)'/g)?.map((k) => k.slice(1, -1)) ?? [];
  assert.ok(kinds.length > 0, 'no SCRIPTS kinds parsed from src/ddl/index.ts');
  const scriptCommands = new Set(kinds.map((k) => `dbx.script.${k}`));
  const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const id of scriptCommands) assert.ok(contributed.has(id), `SCRIPTS registers ${id}, which package.json does not contribute`);
  const missing = [...contributed].filter((id) => !literals.has(id) && !scriptCommands.has(id));
  assert.deepEqual(missing, [], `contributed but never registered (or the registration is dynamic in a new shape): ${missing.join(', ')}`);
});

test('every directly registered command is contributed', () => {
  const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
  const registered: string[] = [];
  for (const f of files) for (const m of f.text.matchAll(/registerCommand\(\s*['"]([^'"]+)['"]/g)) registered.push(m[1]);
  const undeclared = [...new Set(registered)].filter((id) => !contributed.has(id));
  assert.deepEqual(undeclared, [], `registered in code but missing from contributes.commands: ${undeclared.join(', ')}`);
});

test('every contributed view and custom editor is registered', () => {
  const ids = [
    ...Object.values(pkg.contributes.views ?? {}).flat().map((v) => v.id),
    ...(pkg.contributes.customEditors ?? []).map((e) => e.viewType),
  ];
  assert.ok(ids.length > 0);
  const missing = ids.filter((id) => !literals.has(id));
  assert.deepEqual(missing, [], `declared in package.json but no such id in src: ${missing.join(', ')}`);
});

test('every contributed setting is read in the code', () => {
  for (const key of Object.keys(pkg.contributes.configuration.properties)) {
    const rest = key.startsWith('dbx.') ? key.slice(4) : key;
    if (literals.has(key) || allText.includes(`'${rest}'`) || allText.includes(`"${rest}"`)) continue;
    // getConfiguration('dbx.<head>').get('<tail>') reads the setting in two pieces.
    const dot = rest.indexOf('.');
    const head = dot < 0 ? rest : rest.slice(0, dot);
    const tail = dot < 0 ? '' : rest.slice(dot + 1);
    const read = files.some((f) => f.text.includes(`'dbx.${head}'`) && (tail === '' || f.text.includes(`'${tail}'`)));
    assert.ok(read, `setting ${key} is declared but never read`);
  }
});

test('every dbx context key in a when clause exists in the code', () => {
  const whens: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object')
      for (const [k, v] of Object.entries(value)) {
        if (k === 'when' && typeof v === 'string') whens.push(v);
        else walk(v);
      }
  };
  walk(pkg.contributes.menus);
  for (const kb of pkg.contributes.keybindings ?? []) if (kb.when) whens.push(kb.when);
  const tokens = new Set<string>();
  for (const when of whens)
    for (const m of when.matchAll(/[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+/g)) {
      const token = m[0].startsWith('config.') ? m[0].slice('config.'.length) : m[0];
      if (token.startsWith('dbx.')) tokens.add(token);
    }
  const missing = [...tokens].filter((t) => !literals.has(t));
  assert.deepEqual(missing, [], `when clauses mention context keys that src never sets or declares: ${missing.join(', ')}`);
});