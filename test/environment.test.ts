import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENVIRONMENT_PRESETS, parseProfile, presetOf, safetyOf, toStored, type ConnectionProfile } from '../src/core/profiles.ts';
import { statusSeverity, statusView, tagOf, tagParts } from '../src/shared/environment.ts';
import { Deadline, shouldAnnounce } from '../src/sql/runWatch.ts';
import { runAdvancedOptions } from '../src/ui/advancedOptions.ts';
import type { PickItem, Prompter, StepInfo, StepResult } from '../src/ui/wizard.ts';

function profile(raw: Record<string, unknown>): ConnectionProfile {
  const r = parseProfile({ name: 'prod', engine: 'pg', host: 'db', database: 'app', user: 'me', ...raw });
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.profile;
}

type Answer = string | { back: true } | { cancel: true };

// Plays back canned answers; a string must be an option of the pick, or text the question accepts.
class Script implements Prompter {
  readonly asked: string[] = [];
  private readonly answers: Answer[];
  constructor(answers: Answer[]) {
    this.answers = [...answers];
  }
  private next(prompt: string): Answer {
    this.asked.push(prompt);
    const a = this.answers.shift();
    if (a === undefined) throw new Error(`no answer left for: ${prompt}`);
    return a;
  }
  text(_info: StepInfo, o: { prompt: string; value: string; validate?: (v: string) => string | undefined }): Promise<StepResult<string>> {
    const a = this.next(o.prompt);
    return Promise.resolve(typeof a === 'string' ? { value: a } : a);
  }
  pick<T extends string>(_info: StepInfo, o: { placeholder: string; items: PickItem<T>[] }): Promise<StepResult<T>> {
    const a = this.next(o.placeholder);
    if (typeof a === 'string') assert.ok(o.items.some((i) => i.value === a), `${a} is not an option of "${o.placeholder}"`);
    return Promise.resolve(typeof a === 'string' ? { value: a as T } : a);
  }
}

const INFO: StepInfo = { title: 'Add connection', step: 8, totalSteps: 8 };

test('presets set the label, the color and the guard together', () => {
  assert.deepEqual(
    ENVIRONMENT_PRESETS.map((p) => [p.id, p.environment, p.color, p.safety]),
    [
      ['production', 'production', 'red', 'ask'],
      ['production-readonly', 'production', 'red', 'readonly'],
      ['staging', 'staging', 'orange', 'ask'],
      ['development', 'development', 'green', 'normal'],
    ],
  );
  for (const preset of ENVIRONMENT_PRESETS) {
    const fields = { environment: preset.environment, color: preset.color, ...(preset.safety === 'ask' ? { confirmWrites: true } : {}), ...(preset.safety === 'readonly' ? { readOnly: true } : {}) };
    assert.equal(presetOf(fields)?.id, preset.id);
  }
  assert.equal(presetOf({ environment: 'production', color: 'blue', confirmWrites: true }), undefined, 'another color is not the preset');
  assert.equal(presetOf({ environment: 'qa' }), undefined);
  assert.equal(safetyOf({ readOnly: true, confirmWrites: true }), 'readonly', 'read only wins over asking');
});

test('the first question of "Environment and safety" is the kind of server', async () => {
  const production = await runAdvancedOptions(new Script(['safety', 'production', 'done']), INFO, 'pg', {});
  assert.ok('value' in production);
  assert.deepEqual(production.value, { environment: 'production', color: 'red', confirmWrites: true });

  const locked = await runAdvancedOptions(new Script(['safety', 'production-readonly', 'done']), INFO, 'pg', {});
  assert.ok('value' in locked);
  assert.deepEqual(locked.value, { environment: 'production', color: 'red', readOnly: true });

  const development = await runAdvancedOptions(new Script(['safety', 'development', 'done']), INFO, 'mssql', {});
  assert.ok('value' in development);
  assert.deepEqual(development.value, { environment: 'development', color: 'green' });
});

test('a preset replaces what was set before, and leaves the other options alone', async () => {
  const start = { environment: 'qa', color: 'blue' as const, readOnly: true, limits: { maxRows: 9 }, sslCa: '/ca.pem' };
  const r = await runAdvancedOptions(new Script(['safety', 'staging', 'done']), INFO, 'pg', start);
  assert.ok('value' in r);
  assert.deepEqual(r.value, { environment: 'staging', color: 'orange', confirmWrites: true, limits: { maxRows: 9 }, sslCa: '/ca.pem' });
  const cleared = await runAdvancedOptions(new Script(['safety', 'none', 'done']), INFO, 'pg', start);
  assert.ok('value' in cleared);
  assert.deepEqual(cleared.value, { limits: { maxRows: 9 }, sslCa: '/ca.pem' });
});

test('Custom goes on to ask for the label, the color and the guard', async () => {
  const script = new Script(['safety', 'custom', 'qa', 'blue', 'ask', 'done']);
  const r = await runAdvancedOptions(script, INFO, 'pg', {});
  assert.ok('value' in r);
  assert.deepEqual(r.value, { environment: 'qa', color: 'blue', confirmWrites: true });
  assert.equal(script.asked.length, 6);
});

test('Back at the kind of server changes nothing; the current choice is the one offered', async () => {
  const start = { environment: 'production', color: 'red' as const, confirmWrites: true };
  const back = await runAdvancedOptions(new Script(['safety', { back: true }, 'done']), INFO, 'pg', start);
  assert.ok('value' in back);
  assert.deepEqual(back.value, start);
  let active: string | undefined;
  const spy: Prompter = {
    text: (i, o) => new Script([{ cancel: true }]).text(i, o),
    pick: (i, o) => {
      if (o.placeholder === 'What kind of server is this?') active = o.active;
      return new Script(o.placeholder === 'What kind of server is this?' ? [{ cancel: true }] : ['safety']).pick(i, o);
    },
  };
  await runAdvancedOptions(spy, INFO, 'pg', start);
  assert.equal(active, 'production');
  active = undefined;
  await runAdvancedOptions(spy, INFO, 'pg', { environment: 'qa' });
  assert.equal(active, 'custom', 'a label that is no preset is a custom one');
  active = undefined;
  await runAdvancedOptions(spy, INFO, 'pg', {});
  assert.equal(active, 'none');
});

test('the tag of a connection is what a page shows, and nothing when there is nothing to show', () => {
  assert.equal(tagOf(profile({})), undefined);
  assert.equal(tagOf(undefined), undefined);
  assert.deepEqual(tagOf(profile({ environment: 'production', color: 'red', readOnly: true, confirmWrites: true })), { environment: 'production', color: 'red', readOnly: true, confirmWrites: true });
  assert.deepEqual(tagParts({ environment: 'staging', confirmWrites: true }), { label: 'staging', guard: 'asks first' });
  assert.deepEqual(tagParts({ environment: 'production', readOnly: true, confirmWrites: true }), { label: 'production', guard: 'read only' });
  assert.deepEqual(tagParts({ color: 'green' }), { label: '', guard: undefined });
});

test('the status bar says where, how guarded, and how loudly', () => {
  assert.deepEqual(statusView(profile({ name: 'Shop', database: 'shop' })), { icon: 'database', text: 'Shop · shop', severity: undefined });
  assert.deepEqual(statusView(profile({ name: 'shop', database: 'shop' })), { icon: 'database', text: 'shop', severity: undefined }, 'the database is not said twice');
  assert.deepEqual(statusView(profile({ name: 'Shop', database: 'shop', environment: 'production', color: 'red', readOnly: true })), { icon: 'lock', text: 'Shop [production] · shop', severity: 'error' });
  assert.deepEqual(statusView(profile({ name: 'Shop', database: 'shop', confirmWrites: true })), { icon: 'shield', text: 'Shop · shop', severity: 'warning' });
  assert.deepEqual(statusView(profile({ name: 'Stage', database: 'app', color: 'orange', confirmWrites: true })), { icon: 'shield', text: 'Stage · app', severity: 'warning' });
  assert.deepEqual(statusView(profile({ name: 'Notes', engine: 'sqlite', database: 'C:/data/notes.db' })), { icon: 'database', text: 'Notes', severity: undefined }, 'a file is not a database name');
  assert.equal(statusSeverity('green'), undefined);
  assert.equal(statusSeverity('yellow'), 'warning');
});

test('a query limit is read from the connection, written back, and a bad one is dropped', () => {
  const p = profile({ limits: { queryTimeoutSeconds: 30, timeoutSeconds: 5 } });
  assert.deepEqual(p.limits, { timeoutSeconds: 5, queryTimeoutSeconds: 30 });
  assert.deepEqual(toStored(p).limits, { timeoutSeconds: 5, queryTimeoutSeconds: 30 });
  assert.equal(profile({ limits: { queryTimeoutSeconds: 0 } }).limits, undefined);
  assert.equal(profile({ limits: { queryTimeoutSeconds: 'soon' } }).limits, undefined);
});

test('a run that took a while and ended in the background is announced', () => {
  assert.equal(shouldAnnounce(12_000, 10_000, false), true);
  assert.equal(shouldAnnounce(12_000, 10_000, true), false, 'the window was in front: the person saw it end');
  assert.equal(shouldAnnounce(9_999, 10_000, false), false, 'too quick to matter');
  assert.equal(shouldAnnounce(60_000, 0, false), false, '0 turns the notice off');
});

test('a deadline fires once, and not when it was stopped or has no limit', async () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let fired = 0;
  const limit = new Deadline(20, () => fired++);
  limit.start();
  limit.start();
  await wait(60);
  assert.equal(fired, 1);
  assert.equal(limit.expired, true);

  let stoppedFired = 0;
  const stopped = new Deadline(20, () => stoppedFired++);
  stopped.start();
  stopped.stop();
  await wait(50);
  assert.equal(stoppedFired, 0);
  assert.equal(stopped.expired, false);

  let none = 0;
  const unlimited = new Deadline(0, () => none++);
  unlimited.start();
  await wait(30);
  assert.equal(none, 0);
  assert.equal(unlimited.expired, false);
});
