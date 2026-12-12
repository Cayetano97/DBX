import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionProfile } from '../src/core/profiles.ts';
import { editParts, runConnectionWizard, type PickItem, type Prompter, type StepInfo, type StepResult } from '../src/ui/wizard.ts';

type Answer = string | { back: true } | { cancel: true } | { accept: true };

interface Call {
  kind: 'text' | 'pick';
  info: StepInfo;
  prompt: string;
  value?: string;
  password?: boolean;
  validate?: (value: string) => string | undefined;
  items?: PickItem<string>[];
  active?: string;
}

// Plays back canned answers and records what was asked, so the wizard runs without any UI.
class ScriptedPrompter implements Prompter {
  readonly calls: Call[] = [];
  private readonly answers: Answer[];

  constructor(answers: Answer[]) {
    this.answers = [...answers];
  }

  text(info: StepInfo, options: { prompt: string; value: string; password?: boolean; validate?: (value: string) => string | undefined }): Promise<StepResult<string>> {
    this.calls.push({ kind: 'text', info, prompt: options.prompt, value: options.value, password: options.password, validate: options.validate });
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error(`no answer left for step ${info.step}`);
    if (typeof answer === 'string') {
      const problem = options.validate?.(answer);
      if (problem) throw new Error(`"${answer}" was rejected at step ${info.step}: ${problem}`);
      return Promise.resolve({ value: answer });
    }
    return Promise.resolve('accept' in answer ? { value: options.value } : answer);
  }

  pick<T extends string>(info: StepInfo, options: { placeholder: string; items: PickItem<T>[]; active?: T }): Promise<StepResult<T>> {
    this.calls.push({ kind: 'pick', info, prompt: options.placeholder, items: options.items, active: options.active });
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error(`no answer left for step ${info.step}`);
    if (typeof answer === 'string') {
      if (!options.items.some((i) => i.value === answer)) throw new Error(`"${answer}" is not an option at step ${info.step}`);
      return Promise.resolve({ value: answer as T });
    }
    return Promise.resolve('accept' in answer ? { value: (options.active ?? options.items[0].value) as T } : answer);
  }
}

const ACCEPT = { accept: true } as const;

test('creates a PostgreSQL connection and proposes a name', async () => {
  const prompter = new ScriptedPrompter(['pg', 'db.example.com', ACCEPT, 'app', 'me', 's3cret', 'verify', ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.ok(result);
  assert.equal(result.password, 's3cret');
  assert.deepEqual({ ...result.profile, id: '' }, {
    id: '',
    name: 'app @ db.example.com',
    engine: 'pg',
    host: 'db.example.com',
    port: 5432,
    database: 'app',
    user: 'me',
    ssl: 'verify',
  });
  assert.equal(result.profile.id.length, 8);
  assert.deepEqual(prompter.calls.map((c) => c.info.step), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(prompter.calls.every((c) => c.info.totalSteps === 8 && c.info.title === 'Add connection'));
});

test('choosing SQL Server swaps the defaults for host, port, database, user and security', async () => {
  const prompter = new ScriptedPrompter(['mssql', ACCEPT, ACCEPT, ACCEPT, ACCEPT, '', 'encrypt-trust', ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.ok(result);
  const byPrompt = (text: string) => prompter.calls.find((c) => c.prompt.startsWith(text))!;
  assert.equal(byPrompt('Port').value, '1433');
  assert.equal(byPrompt('Database name').value, 'master');
  assert.equal(byPrompt('User name').value, 'sa');
  assert.equal(result.profile.encrypt, true);
  assert.equal(result.profile.trustServerCertificate, true);
  assert.equal('ssl' in result.profile, false);
  assert.equal(result.password, '');
  assert.equal(result.profile.name, 'master @ localhost (SQL Server)');
});

test('a chosen engine skips its question and brings its own defaults', async () => {
  const prompter = new ScriptedPrompter([ACCEPT, ACCEPT, ACCEPT, ACCEPT, '', 'encrypt-trust', ACCEPT]);
  const result = await runConnectionWizard(prompter, { chosenEngine: 'mssql', takenNames: [] });
  assert.ok(result);
  assert.equal(result.profile.engine, 'mssql');
  assert.equal(prompter.calls.length, 7);
  assert.ok(prompter.calls.every((c) => c.prompt !== 'Database engine' && c.info.totalSteps === 7));
  const byPrompt = (text: string) => prompter.calls.find((c) => c.prompt.startsWith(text))!;
  assert.equal(byPrompt('Port').value, '1433');
  assert.equal(byPrompt('Database name').value, 'master');
  assert.equal(byPrompt('User name').value, 'sa');
  assert.equal(result.profile.encrypt, true);
  assert.equal(result.profile.trustServerCertificate, true);
  assert.equal(result.profile.name, 'master @ localhost (SQL Server)');
});

test('a chosen SQLite asks only for the file path and the name', async () => {
  const prompter = new ScriptedPrompter(['notes.db', ACCEPT]);
  const result = await runConnectionWizard(prompter, { chosenEngine: 'sqlite', takenNames: [] });
  assert.ok(result);
  assert.deepEqual(prompter.calls.map((c) => c.prompt), ['Path of the database file', 'Name shown in the DBX view']);
  assert.equal(result.profile.engine, 'sqlite');
  assert.equal(result.profile.database, 'notes.db');
  assert.equal(result.profile.host, '');
  assert.equal(result.profile.port, 0);
  assert.equal(result.profile.user, '');
});

test('Back revisits the previous question with the answer already given', async () => {
  const prompter = new ScriptedPrompter(['pg', 'wrong-host', { back: true }, 'right-host', ACCEPT, ACCEPT, ACCEPT, 'pw', ACCEPT, ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.ok(result);
  assert.equal(result.profile.host, 'right-host');
  const hostAsks = prompter.calls.filter((c) => c.prompt.startsWith('Server host'));
  assert.deepEqual(hostAsks.map((c) => c.value), ['localhost', 'wrong-host']);
});

test('cancelling at any point resolves to undefined', async () => {
  for (const at of [0, 1, 3, 6, 7]) {
    const answers: Answer[] = ['pg', 'h', '5432', 'd', 'u', 'p', 'disable', 'n'];
    answers[at] = { cancel: true };
    assert.equal(await runConnectionWizard(new ScriptedPrompter(answers), { takenNames: [] }), undefined, `cancel at step ${at + 1}`);
  }
});

test('validators reject empty and malformed answers', async () => {
  const prompter = new ScriptedPrompter(['pg', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT]);
  await runConnectionWizard(prompter, { takenNames: ['app @ localhost'] });
  const ask = (text: string) => prompter.calls.find((c) => c.prompt.startsWith(text))!;
  assert.match(ask('Server host').validate!('  ')!, /Host is required/);
  assert.equal(ask('Server host').validate!('db'), undefined);
  assert.match(ask('Port').validate!('99999')!, /1 and 65535/);
  assert.match(ask('Port').validate!('abc')!, /1 and 65535/);
  assert.match(ask('Database name').validate!('')!, /Database is required/);
  assert.match(ask('User name').validate!('')!, /User is required/);
  assert.equal(ask('Password').validate, undefined);
  assert.match(ask('Name shown').validate!('')!, /Name is required/);
  assert.match(ask('Name shown').validate!('app @ localhost')!, /already uses/);
  assert.equal(ask('Name shown').value, 'postgres @ localhost');
});

test('the proposed name skips names that are taken', async () => {
  const prompter = new ScriptedPrompter(['pg', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: ['postgres @ localhost'] });
  assert.equal(result?.profile.name, 'postgres @ localhost (2)');
});

test('the proposed name follows the host when the user goes back and changes it', async () => {
  const back = { back: true } as const;
  const prompter = new ScriptedPrompter(['pg', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, back, back, back, back, back, back, 'other-host', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.equal(result?.profile.host, 'other-host');
  assert.equal(result?.profile.name, 'postgres @ other-host');
});

const existing: ConnectionProfile = { id: 'abc12345', name: 'prod', engine: 'mssql', host: 'sql.corp', port: 1444, database: 'sales', user: 'reader', encrypt: true, trustServerCertificate: true };

test('editing prefills every answer, skips the engine and keeps the id', async () => {
  const prompter = new ScriptedPrompter([ACCEPT, ACCEPT, ACCEPT, ACCEPT, '', ACCEPT, ACCEPT]);
  const result = await runConnectionWizard(prompter, { existing, takenNames: ['other'] });
  assert.ok(result);
  assert.deepEqual(result.profile, existing);
  assert.equal(result.password, undefined, 'empty password keeps the stored one');
  assert.equal(prompter.calls.length, 7);
  assert.equal(prompter.calls[0].info.title, 'Edit connection: prod');
  assert.equal(prompter.calls[0].value, 'sql.corp');
  assert.equal(prompter.calls[1].value, '1444');
  assert.equal(prompter.calls[5].active, 'encrypt-trust');
  assert.equal(prompter.calls[6].validate!('prod'), undefined, 'own name stays valid');
  assert.match(prompter.calls[6].validate!('other')!, /already uses/);
});

test('editing with a new password returns it', async () => {
  const result = await runConnectionWizard(new ScriptedPrompter([ACCEPT, ACCEPT, ACCEPT, ACCEPT, 'new-pass', ACCEPT, ACCEPT]), { existing, takenNames: [] });
  assert.equal(result?.password, 'new-pass');
});

test('a draft from a failed test is picked up again, id included', async () => {
  const draft = { profile: { ...existing, id: 'draft001', name: 'draft', engine: 'pg' as const, port: 5433, ssl: 'verify' as const }, password: 'typed' };
  const prompter = new ScriptedPrompter(['pg', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT]);
  const result = await runConnectionWizard(prompter, { draft, takenNames: [] });
  assert.equal(result?.profile.id, 'draft001');
  assert.equal(result?.profile.name, 'draft');
  assert.equal(result?.profile.port, 5433);
  assert.equal(result?.profile.ssl, 'verify');
  assert.equal(result?.password, 'typed');
});

test('a SQLite connection asks for engine, file and name only', async () => {
  const prompter = new ScriptedPrompter(['sqlite', '/data/notes.db', ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.ok(result);
  assert.equal(result.password, '');
  assert.deepEqual({ ...result.profile, id: '' }, { id: '', name: 'notes.db (SQLite)', engine: 'sqlite', host: '', port: 0, database: '/data/notes.db', user: '' });
  assert.deepEqual(prompter.calls.map((c) => c.info.step), [1, 2, 3]);
  assert.deepEqual(prompter.calls.slice(1).map((c) => c.info.totalSteps), [3, 3]);
  assert.equal(prompter.calls[1].prompt, 'Path of the database file');
});

test('MySQL and Oracle take the engine defaults, ask for SSL and keep what was typed', async () => {
  const mysql = new ScriptedPrompter(['mysql', ACCEPT, ACCEPT, ACCEPT, ACCEPT, 'pw', 'verify', ACCEPT]);
  const m = await runConnectionWizard(mysql, { takenNames: [] });
  assert.ok(m);
  assert.deepEqual({ ...m.profile, id: '' }, { id: '', name: 'mysql @ localhost (MySQL)', engine: 'mysql', host: 'localhost', port: 3306, database: 'mysql', user: 'root', ssl: 'verify' });
  assert.deepEqual(mysql.calls[6].items?.map((i) => i.value), ['disable', 'verify', 'no-verify']);

  const oracle = new ScriptedPrompter(['oracle', 'db.example.com', ACCEPT, 'XEPDB1', ACCEPT, 'pw', ACCEPT, ACCEPT]);
  const o = await runConnectionWizard(oracle, { takenNames: [] });
  assert.ok(o);
  assert.deepEqual({ ...o.profile, id: '' }, { id: '', name: 'XEPDB1 @ db.example.com (Oracle)', engine: 'oracle', host: 'db.example.com', port: 1521, database: 'XEPDB1', user: 'system', ssl: 'verify' });
  assert.match(oracle.calls[3].prompt, /Service name/);
});

test('a plain connection is only proposed for a server on this machine', async () => {
  const proposed = async (host: string | typeof ACCEPT): Promise<string | undefined> => {
    const prompter = new ScriptedPrompter(['pg', host, ACCEPT, ACCEPT, ACCEPT, '', ACCEPT, ACCEPT]);
    const result = await runConnectionWizard(prompter, { takenNames: [] });
    assert.equal(prompter.calls[6].active, result?.profile.ssl, 'what is saved is what was shown as picked');
    return result?.profile.ssl;
  };
  for (const host of [ACCEPT, '127.0.0.1', '::1', 'db.localhost'] as const) assert.equal(await proposed(host), 'disable', String(host));
  for (const host of ['db.example.com', '10.0.0.5', 'localhost.example.com']) assert.equal(await proposed(host), 'verify', host);
  // what was picked stays picked when the host is changed afterwards
  const back = { back: true } as const;
  const prompter = new ScriptedPrompter(['pg', ACCEPT, ACCEPT, ACCEPT, ACCEPT, '', 'no-verify', back, back, back, back, back, back, 'db.example.com', ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT, ACCEPT]);
  assert.equal((await runConnectionWizard(prompter, { takenNames: [] }))?.profile.ssl, 'no-verify');
});

test('Back from the database question of a SQLite connection goes to the engine, not to a question it does not ask', async () => {
  const prompter = new ScriptedPrompter(['sqlite', { back: true }, 'sqlite', '/a.db', ACCEPT]);
  const result = await runConnectionWizard(prompter, { takenNames: [] });
  assert.ok(result);
  assert.deepEqual(prompter.calls.map((c) => c.info.step), [1, 2, 1, 2, 3]);
});

test('editing a SQLite connection changes the file and nothing else is asked', async () => {
  const existing: ConnectionProfile = { id: 'a', name: 'notes', engine: 'sqlite', host: '', port: 0, database: '/old.db', user: '' };
  const prompter = new ScriptedPrompter(['/new.db', ACCEPT]);
  const result = await runConnectionWizard(prompter, { existing, takenNames: ['notes'] });
  assert.ok(result);
  assert.equal(result.profile.database, '/new.db');
  assert.equal(result.profile.id, 'a');
  assert.deepEqual(prompter.calls.map((c) => c.info.totalSteps), [2, 2]);
});

test('editing one part asks only its questions and keeps everything else', async () => {
  const withMore: ConnectionProfile = { ...existing, group: 'Prod/eu', environment: 'production', color: 'red', limits: { maxRows: 5 } };
  const prompter = new ScriptedPrompter(['sql2.corp', '1500']);
  const result = await runConnectionWizard(prompter, { existing: withMore, only: ['host', 'port'], takenNames: [] });
  assert.ok(result);
  assert.deepEqual(result.profile, { ...withMore, host: 'sql2.corp', port: 1500 });
  assert.equal(result.password, undefined);
  assert.deepEqual(prompter.calls.map((c) => [c.info.step, c.info.totalSteps]), [[1, 2], [2, 2]]);
});

test('renaming through the wizard is one question, and the name must still be free', async () => {
  const prompter = new ScriptedPrompter(['staging']);
  const result = await runConnectionWizard(prompter, { existing, only: ['name'], takenNames: ['other'] });
  assert.equal(result?.profile.name, 'staging');
  assert.equal(result?.profile.id, existing.id);
  assert.match(prompter.calls[0].validate!('other')!, /already uses/);
});

test('editing only the password returns it and leaves the connection as it is', async () => {
  const result = await runConnectionWizard(new ScriptedPrompter(['new-pass']), { existing, only: ['password'], takenNames: [] });
  assert.equal(result?.password, 'new-pass');
  assert.deepEqual(result?.profile, existing);
});

test('a question that does not apply to the engine is not asked, and nothing to ask is no answer', async () => {
  const lite: ConnectionProfile = { id: 'a', name: 'notes', engine: 'sqlite', host: '', port: 0, database: '/old.db', user: '', group: 'Local' };
  const prompter = new ScriptedPrompter([]);
  assert.equal(await runConnectionWizard(prompter, { existing: lite, only: ['host', 'security'], takenNames: [] }), undefined);
  assert.equal(prompter.calls.length, 0);
  const result = await runConnectionWizard(new ScriptedPrompter(['/new.db']), { existing: lite, only: ['database'], takenNames: [] });
  assert.deepEqual(result?.profile, { ...lite, database: '/new.db' });
});

test('the editable parts follow the engine', () => {
  const ids = (engine: Parameters<typeof editParts>[0]) => editParts(engine).map((p) => p.id);
  assert.deepEqual(ids('pg'), ['name', 'server', 'database', 'login', 'security', 'advanced', 'all']);
  assert.deepEqual(ids('sqlite'), ['name', 'database', 'advanced', 'all']);
  assert.equal(editParts('pg').at(-1)?.keys, undefined, 'the last one goes through everything');
});

test('editing keeps the folder of the connection', async () => {
  const grouped: ConnectionProfile = { ...existing, group: 'Clients/Acme' };
  const result = await runConnectionWizard(new ScriptedPrompter([ACCEPT, ACCEPT, ACCEPT, ACCEPT, '', ACCEPT, ACCEPT]), { existing: grouped, takenNames: [] });
  assert.equal(result?.profile.group, 'Clients/Acme');
});
