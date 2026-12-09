import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProfile, sameTarget, toConfig, toStored, type ConnectionProfile } from '../src/core/profiles.ts';
import { advancedOf, runAdvancedOptions, withAdvanced } from '../src/ui/advancedOptions.ts';
import { runConnectionWizard, type PickItem, type Prompter, type StepInfo, type StepResult } from '../src/ui/wizard.ts';

function profile(raw: Record<string, unknown>): ConnectionProfile {
  const r = parseProfile({ name: 'prod', engine: 'pg', host: 'db', database: 'app', user: 'me', ...raw });
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.profile;
}

test('the new fields are read and written back as they were', () => {
  const raw = {
    id: 'prod',
    name: 'prod',
    engine: 'pg',
    host: 'db',
    port: 5432,
    database: 'app',
    user: 'me',
    ssl: 'verify',
    sslCa: '/ca.pem',
    sslCert: '/c.pem',
    sslKey: '/k.pem',
    ssh: { host: 'bastion', port: 2222, user: 'jump', privateKey: '~/.ssh/id' },
    readOnly: true,
    confirmWrites: true,
    environment: 'production',
    color: 'red',
    limits: { timeoutSeconds: 30, maxRows: 500 },
  };
  assert.deepEqual(toStored(profile(raw)), raw);
});

test('a wrong colour or tunnel is refused, and a wrong limit is dropped', () => {
  assert.equal(parseProfile({ name: 'a', engine: 'sqlite', database: 'x.db', color: 'pink' }).ok, false);
  assert.equal(parseProfile({ name: 'a', engine: 'pg', host: 'h', database: 'd', user: 'u', ssh: { host: 'b' } }).ok, false);
  assert.equal(parseProfile({ name: 'a', engine: 'pg', host: 'h', database: 'd', user: 'u', ssh: { host: 'b', user: 'u', port: 0 } }).ok, false);
  assert.deepEqual(profile({ limits: { maxRows: -5, maxResultMB: 'many', timeoutSeconds: 12.7 } }).limits, { timeoutSeconds: 12 });
});

test('sqlite takes the environment, colour, safety and limits too', () => {
  const p = parseProfile({ name: 'n', engine: 'sqlite', database: 'x.db', environment: 'local', color: 'green', confirmWrites: true, limits: { maxRows: 10 } });
  assert.ok(p.ok);
  assert.deepEqual(toStored(p.profile), { id: 'n', name: 'n', engine: 'sqlite', database: 'x.db', confirmWrites: true, environment: 'local', color: 'green', limits: { maxRows: 10 } });
});

test('how a connection is shown or limited does not make it another server, but a tunnel or a certificate does', () => {
  const a = profile({});
  assert.equal(sameTarget(a, { ...a, color: 'red', environment: 'x', confirmWrites: true, limits: { maxRows: 1 }, readOnly: true, name: 'other' }), true);
  assert.equal(sameTarget(a, { ...a, ssh: { host: 'b', port: 22, user: 'u' } }), false);
  assert.equal(sameTarget(a, { ...a, sslCa: '/ca.pem' }), false);
});

test('the config carries the tunnel end, the real host for the certificate, the files read and the own timeout', () => {
  const c = toConfig(profile({ limits: { timeoutSeconds: 40 } }), 'pw', 15_000, { tls: { ca: 'PEM' }, via: { host: '127.0.0.1', port: 5555 } });
  assert.deepEqual({ host: c.host, port: c.port, serverName: c.serverName, tls: c.tls, timeout: c.connectTimeoutMs }, { host: '127.0.0.1', port: 5555, serverName: 'db', tls: { ca: 'PEM' }, timeout: 40_000 });
  const plain = toConfig(profile({}), 'pw', 15_000);
  assert.equal(plain.serverName, undefined);
  assert.equal(plain.tls, undefined);
  assert.equal(plain.host, 'db');
});

type Answer = string | { back: true } | { cancel: true };

// Plays back canned answers; a string must be a valid answer (an option of the pick, or text the question accepts).
class Script implements Prompter {
  private readonly answers: Answer[];
  constructor(answers: Answer[]) {
    this.answers = [...answers];
  }
  private next(prompt: string): Answer {
    const a = this.answers.shift();
    if (a === undefined) throw new Error(`no answer left for: ${prompt}`);
    return a;
  }
  text(_info: StepInfo, o: { prompt: string; value: string; validate?: (v: string) => string | undefined }): Promise<StepResult<string>> {
    const a = this.next(o.prompt);
    if (typeof a === 'string') {
      const problem = o.validate?.(a);
      if (problem) throw new Error(`"${a}" rejected: ${problem}`);
      return Promise.resolve({ value: a });
    }
    return Promise.resolve(a);
  }
  pick<T extends string>(_info: StepInfo, o: { placeholder: string; items: PickItem<T>[] }): Promise<StepResult<T>> {
    const a = this.next(o.placeholder);
    if (typeof a === 'string') {
      assert.ok(
        o.items.some((i) => i.value === a),
        `${a} is not an option of "${o.placeholder}"`,
      );
      return Promise.resolve({ value: a as T });
    }
    return Promise.resolve(a);
  }
}

const INFO: StepInfo = { title: 'Add connection', step: 8, totalSteps: 8 };

test('the menu sets an SSH tunnel with a key; its passphrase is kept apart from the profile', async () => {
  const r = await runAdvancedOptions(new Script(['ssh', 'yes', 'bastion.example.com', '2222', 'jump', '~/.ssh/id_ed25519', 'hunter2', 'done']), INFO, 'pg', {});
  assert.ok('value' in r);
  assert.deepEqual(r.value.ssh, { host: 'bastion.example.com', port: 2222, user: 'jump', privateKey: '~/.ssh/id_ed25519' });
  assert.deepEqual(r.value.sshSecret, { passphrase: 'hunter2' });
  assert.equal(JSON.stringify(withAdvanced(profile({}), r.value)).includes('hunter2'), false);
});

test('without a key the tunnel takes a password', async () => {
  const r = await runAdvancedOptions(new Script(['ssh', 'yes', 'b', '22', 'u', '', 'pw', 'done']), INFO, 'mssql', {});
  assert.ok('value' in r);
  assert.deepEqual(r.value.sshSecret, { password: 'pw' });
  assert.equal(r.value.ssh?.privateKey, undefined);
});

test('"No SSH tunnel" takes it off', async () => {
  const start = advancedOf(profile({ ssh: { host: 'b', port: 22, user: 'u' } }));
  const r = await runAdvancedOptions(new Script(['ssh', 'no', 'done']), INFO, 'pg', start);
  assert.ok('value' in r);
  assert.equal(r.value.ssh, undefined);
});

test('environment, colour and safety: the last choice made is the one kept', async () => {
  const r = await runAdvancedOptions(new Script(['safety', 'custom', 'production', 'red', 'ask', 'safety', 'custom', 'production', 'red', 'readonly', 'done']), INFO, 'pg', {});
  assert.ok('value' in r);
  assert.deepEqual(r.value, { environment: 'production', color: 'red', readOnly: true });
});

test('Back inside a section keeps what the connection had; empty answers clear files and limits', async () => {
  const start = advancedOf(profile({ sslCa: '/ca.pem', limits: { maxRows: 5 } }));
  const kept = await runAdvancedOptions(new Script(['tls', { back: true }, 'done']), INFO, 'pg', start);
  assert.ok('value' in kept);
  assert.equal(kept.value.sslCa, '/ca.pem');
  const cleared = await runAdvancedOptions(new Script(['tls', '', '', '', 'limits', '', '', '', '', '', 'done']), INFO, 'pg', start);
  assert.ok('value' in cleared);
  assert.deepEqual(cleared.value, {});
});

test('SQLite offers no SSH or certificates', async () => {
  let items: string[] = [];
  const quit = new Script([{ cancel: true }]);
  const spy: Prompter = {
    text: (i, o) => quit.text(i, o),
    pick: (i, o) => {
      items = o.items.map((x) => x.value);
      return quit.pick(i, o);
    },
  };
  await runAdvancedOptions(spy, INFO, 'sqlite', {});
  assert.deepEqual(items, ['done', 'safety', 'limits']);
});

test('limits take whole numbers only', async () => {
  const r = await runAdvancedOptions(new Script(['limits', '30', '', '', '', '', 'done']), INFO, 'pg', {});
  assert.ok('value' in r);
  assert.deepEqual(r.value.limits, { timeoutSeconds: 30 });
  await assert.rejects(runAdvancedOptions(new Script(['limits', 'abc']), INFO, 'pg', {}), /rejected/);
});

test('editing a connection in the wizard keeps what its questions do not ask about', async () => {
  const existing = profile({ id: 'prod', color: 'red', confirmWrites: true, limits: { maxRows: 9 }, ssh: { host: 'b', port: 22, user: 'u' }, sslCa: '/ca.pem' });
  // every question takes its current value
  const prompter: Prompter = {
    text: (_i, o) => Promise.resolve({ value: o.value }),
    pick: (_i, o) => Promise.resolve({ value: (o.active ?? o.items[0].value) as never }),
  };
  const r = await runConnectionWizard(prompter, { existing, takenNames: [] });
  assert.ok(r);
  assert.equal(r.profile.color, 'red');
  assert.equal(r.profile.confirmWrites, true);
  assert.deepEqual(r.profile.limits, { maxRows: 9 });
  assert.deepEqual(r.profile.ssh, { host: 'b', port: 22, user: 'u' });
  assert.equal(r.profile.sslCa, '/ca.pem');
});
