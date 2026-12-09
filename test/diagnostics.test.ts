import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDiagnostics, type DiagnosticsInput } from '../src/core/diagnostics.ts';

const base: DiagnosticsInput = {
  extensionVersion: '0.1.1',
  vscodeVersion: '1.105.0',
  platform: 'win32',
  arch: 'x64',
  node: '22.1.0',
  language: 'es',
  remote: '',
  connections: [],
  settings: {},
};

test('the report has the versions, the system and the language', () => {
  const text = buildDiagnostics(base);
  assert.match(text, /^DBX 0\.1\.1\nVS Code 1\.105\.0\nwin32 x64, Node 22\.1\.0\nDisplay language: es/);
  assert.match(text, /Connections: 0/);
  assert.match(text, /Changed settings:\n {2}\(none\)/);
  assert.equal(buildDiagnostics({ ...base, remote: 'wsl' }).split('\n')[1], 'VS Code 1.105.0 (wsl)');
});

test('connections are counted by engine and state, and never named', () => {
  const text = buildDiagnostics({
    ...base,
    connections: [
      { engine: 'pg', state: 'connected', serverVersion: 'PostgreSQL 16.2' },
      { engine: 'pg', state: 'connected', serverVersion: 'PostgreSQL 16.2' },
      { engine: 'mssql', state: 'error' },
      { engine: 'redis', state: 'disconnected' },
    ],
  });
  assert.match(text, /Connections: 4/);
  assert.match(text, /2 × pg · connected · PostgreSQL 16\.2/);
  assert.match(text, /1 × mssql · error/);
  assert.match(text, /1 × redis · disconnected/);
});

test('settings are listed, but what is the person\'s own (connections, folders) is only said to be set', () => {
  const text = buildDiagnostics({
    ...base,
    settings: {
      'dbx.sql.timeoutSeconds': 30,
      'dbx.connections': [{ name: 'Secret shop', host: 'db.internal', user: 'admin', password: 'hunter2' }],
      'dbx.mcp.connections': ['Secret shop'],
      'dbx.savedQueries.folder': 'C:/Users/me/queries',
    },
  });
  assert.match(text, /dbx\.sql\.timeoutSeconds: 30/);
  assert.match(text, /dbx\.connections: \(set\)/);
  assert.match(text, /dbx\.mcp\.connections: \(set\)/);
  assert.match(text, /dbx\.savedQueries\.folder: \(set\)/);
  for (const secret of ['Secret shop', 'db.internal', 'admin', 'hunter2', 'C:/Users/me']) assert.ok(!text.includes(secret), `${secret} must not be in the report`);
});
