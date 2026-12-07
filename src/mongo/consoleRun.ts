// What the MongoDB console does with what is typed: reads the statements, decides for each whether it may run on this connection (a read only connection
// refuses what changes anything, a dangerous one is asked about, what a console cannot do is refused with the reason), runs it and writes the reply as
// a shell would. Nothing here knows about VS Code: the question to the person is a function that is handed in.
import type { ConsoleEntry } from '../redis/protocol.ts';
import { formatBytes } from '../redis/format.ts';
import { toShell } from './format.ts';
import { classify, readOnlyProblem } from './safety.ts';
import type { MongoSession, RunResult } from './session.ts';
import { parseStatements, type Json, type Statement } from './shell.ts';

export interface RunPolicy {
  readOnly: boolean;
  /** Asked before a dangerous statement; false stops it (and a script at that line). */
  confirm(kind: 'dangerous' | 'write', what: string): Promise<boolean>;
  /** Asked before a write on a connection that wants to be asked about every one. */
  confirmWrites: boolean;
  isCancelled?: () => boolean;
}

/** The place a console works in: `use` changes it. */
export interface ConsoleState {
  db: string;
}

/** Documents shown by one statement; the rest is said, not printed. */
export const MAX_DOCS = 100;
const MAX_TEXT = 1_000_000;

let counter = 0;

export const validDatabaseName = (name: string): string | undefined =>
  name === '' ? 'A database needs a name' : /[\s/\\."$*<>:|?\0]/.test(name) ? 'A database name has no spaces or any of / \\ . " $ * < > : | ?' : name.length > 63 ? 'A database name is at most 63 characters' : undefined;

/** The reply of a statement as the console shows it. */
export function showResult(result: RunResult): string {
  let text: string;
  if (result.kind === 'names') text = result.names.join('\n');
  else if (result.kind === 'value') text = typeof result.value === 'string' ? result.value : toShell(result.value as Json);
  else if (result.docs.length === 0) text = result.more ? '' : '(no documents)';
  else text = toShell(result.docs, 2);
  if (result.kind === 'docs' && result.more) text += `${text ? '\n' : ''}… more documents: add .limit(n) or .skip(n), or narrow the filter`;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… cut: the reply is longer than ${formatBytes(MAX_TEXT)}` : text;
}

/** Runs the statements in a text, one entry for each. Stops at the first that is refused, fails or that the person turns down. */
export async function runMongoText(session: MongoSession, state: ConsoleState, text: string, policy: RunPolicy, push: (entry: ConsoleEntry) => void, changed: () => void): Promise<void> {
  const parsed = parseStatements(text);
  if (!parsed.ok) {
    push({ id: ++counter, command: text.trim().split('\n')[0] ?? text, text: parsed.error, ok: false, ms: 0 });
    return;
  }
  for (const statement of parsed.value) {
    if (policy.isCancelled?.()) return;
    const entry = await runStatement(session, state, statement, policy, changed);
    push(entry);
    if (!entry.ok) return;
  }
}

export async function runStatement(session: MongoSession, state: ConsoleState, s: Statement, policy: RunPolicy, changed: () => void = () => undefined): Promise<ConsoleEntry> {
  const id = ++counter;
  const refuse = (text: string): ConsoleEntry => ({ id, command: s.text, text, ok: false, ms: 0 });
  const started = performance.now();
  const done = (text: string): ConsoleEntry => ({ id, command: s.text, text, ok: true, ms: Math.round(performance.now() - started) });
  if (s.kind === 'use') {
    const problem = validDatabaseName(s.database);
    if (problem) return refuse(problem);
    state.db = s.database;
    return done(`switched to db ${s.database}`);
  }
  if (state.db === '' && (s.kind === 'collection' || s.kind === 'db' || (s.kind === 'show' && s.what === 'collections'))) return refuse('No database is selected: type use <database> first.');
  try {
    if (s.kind === 'show') {
      if (s.what === 'dbs') {
        const list = await session.listDatabases();
        const width = Math.max(0, ...list.map((d) => d.name.length));
        return done(list.map((d) => `${d.name.padEnd(width)}  ${d.empty ? 'empty' : formatBytes(d.sizeOnDisk)}`).join('\n') || '(no databases)');
      }
      const list = await session.listCollections(state.db, false);
      return done(list.map((c) => c.name + (c.type === 'view' ? '  (view)' : c.type === 'timeseries' ? '  (time series)' : '')).join('\n') || '(no collections)');
    }
    const c = classify(s);
    if (c.kind === 'unsupported') return refuse(c.reason ?? `${c.name} cannot run in the console.`);
    if (policy.readOnly) {
      const problem = readOnlyProblem(c);
      if (problem) return refuse(problem);
    } else if (c.kind === 'dangerous') {
      if (!(await policy.confirm('dangerous', `${c.name} can lose data or change how the server works.\n\n${s.text}`))) return refuse('Cancelled.');
    } else if (c.kind === 'write' && policy.confirmWrites) {
      if (!(await policy.confirm('write', s.text))) return refuse('Cancelled.');
    }
    const result = await session.run(state.db, s, { maxDocs: MAX_DOCS, ...(policy.isCancelled ? { isCancelled: policy.isCancelled } : {}) });
    if (c.kind !== 'read') changed();
    return done(showResult(result));
  } catch (err) {
    return { id, command: s.text, text: `Error: ${err instanceof Error ? err.message : String(err)}`, ok: false, ms: Math.round(performance.now() - started) };
  }
}
