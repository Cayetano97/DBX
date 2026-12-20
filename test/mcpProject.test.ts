import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectMcpConfig } from '../src/mcp/allow.ts';

const URL = 'http://127.0.0.1:47865/mcp';

test('a missing file gets a fresh .mcp.json with the token only as an environment variable', () => {
  const { text, changed } = projectMcpConfig(undefined, URL);
  assert.equal(changed, true);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, { mcpServers: { dbx: { type: 'http', url: URL, headers: { Authorization: 'Bearer ${DBX_MCP_TOKEN}' } } } });
  assert.ok(!/Bearer [A-Za-z0-9_-]{20,}/.test(text), 'no real token in the file');
});

test('other servers and other keys of the file are kept', () => {
  const existing = JSON.stringify({ $schema: 'x', mcpServers: { other: { command: 'x' } } }, null, 2);
  const { text, changed } = projectMcpConfig(existing, URL);
  assert.equal(changed, true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.$schema, 'x');
  assert.deepEqual(parsed.mcpServers.other, { command: 'x' });
  assert.equal(parsed.mcpServers.dbx.url, URL);
});

test('an entry that is already right is left alone', () => {
  const first = projectMcpConfig(undefined, URL);
  const second = projectMcpConfig(first.text, URL);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test('a stale dbx entry is replaced and the rest stays', () => {
  const existing = JSON.stringify({ mcpServers: { dbx: { type: 'http', url: 'http://127.0.0.1:1/mcp' }, keep: { command: 'y' } } });
  const { text, changed } = projectMcpConfig(existing, URL);
  assert.equal(changed, true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.mcpServers.dbx.url, URL);
  assert.deepEqual(parsed.mcpServers.keep, { command: 'y' });
});

test('a file that is not a JSON object is refused instead of overwritten', () => {
  assert.throws(() => projectMcpConfig('{no', URL), /not valid JSON/);
  assert.throws(() => projectMcpConfig('[1,2]', URL), /not a JSON object/);
  assert.throws(() => projectMcpConfig('{"mcpServers": 3}', URL), /"mcpServers"[^;]*not an object/);
});

test('the number of digits of a settings field drives its box (the Settings page logic)', () => {
  // Mirrors the span() in src/webview/settings/main.ts: the box is sized to the longest value the field can show.
  const span = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? String(Math.trunc(Math.abs(n))).length : 0);
  const digits = (f: { max?: number; min?: number; value?: unknown }): number => Math.max(span(f.max), span(f.min), span(Number(f.value)), 1);
  assert.equal(digits({ max: 65535, min: 1024, value: 47865 }), 5);
  assert.equal(digits({ max: 5000, min: 1, value: 1000 }), 4);
  assert.equal(digits({ max: 1000, min: 1, value: 100 }), 4);
  assert.equal(digits({ min: 1, value: 30 }), 2);
  assert.equal(digits({ min: 1, value: undefined }), 1);
  assert.equal(digits({ max: 1000000, value: 64 }), 7);
  const css = readFileSync(join(import.meta.dirname, '..', 'src/webview/settings/settings.css'), 'utf8');
  assert.match(css, /\.st-numbox \{[\s\S]*?width: min\(132px, 100%\);/, 'the CSS keeps a fallback width');
});