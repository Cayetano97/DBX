import { tr } from '../shared/translate.ts';
// What the console does with what is typed: reads the commands (one per line; comments are skipped), decides for each whether it may run on this connection
// (read only refuses what changes things, dangerous commands and KEYS are asked about, what a console cannot do is refused with the reason), runs it and
// writes the reply as redis-cli would. Nothing here knows about VS Code: the question to the person is a function that is handed in.
import { readScript, splitCommand } from './commandLine.ts';
import { formatReply, RedisError, replyToData, type Reply } from './format.ts';
import type { ConsoleEntry } from './protocol.ts';
import { classify, readOnlyProblem, type Classified } from './safety.ts';
import type { RedisSession } from './session.ts';

export interface RunPolicy {
  readOnly: boolean;
  /** Asked before a dangerous command (or a heavy one); false stops it (and a script at that line). */
  confirm(kind: 'dangerous' | 'heavy' | 'write', what: string): Promise<boolean>;
  /** Asked before a write on a connection that wants to be asked about every one. */
  confirmWrites: boolean;
  isCancelled?: () => boolean;
}

/** Commands whose reply is a status, not a string: redis-cli prints them bare (`OK`, `PONG`, `string`). */
const STATUS = new Set(['set', 'ping', 'select', 'flushall', 'flushdb', 'rename', 'lset', 'ltrim', 'mset', 'hmset', 'type', 'auth', 'restore', 'migrate', 'save', 'bgsave', 'bgrewriteaof', 'debug', 'client setname', 'config set', 'config rewrite', 'config resetstat', 'script flush', 'script kill', 'acl setuser', 'acl save', 'acl load', 'function flush', 'slowlog reset', 'readonly', 'readwrite']);

/** The reply of a command as the console shows it. */
export function showReply(classified: Classified, args: readonly Buffer[], reply: Reply): string {
  const isStatusCommand = STATUS.has(classified.name) && !(classified.name === 'set' && args.some((a, i) => i > 2 && a.toString('utf8').toLowerCase() === 'get')) && !(classified.name === 'ping' && args.length > 1);
  if (isStatusCommand && Buffer.isBuffer(reply) && /^[ -~]{1,40}$/.test(reply.toString('utf8'))) return reply.toString('utf8');
  return formatReply(reply);
}

let counter = 0;

/** Runs the commands in a text, one entry for each. Stops at the first that is refused or that the person turns down. */
export async function runText(session: RedisSession, db: number, text: string, policy: RunPolicy, push: (entry: ConsoleEntry) => void): Promise<void> {
  const lines = readScript(text);
  for (const { text: line } of lines) {
    if (policy.isCancelled?.()) return;
    const entry = await runLine(session, db, line, policy);
    push(entry);
    if (!entry.ok) return;
  }
}

export async function runLine(session: RedisSession, db: number, line: string, policy: RunPolicy): Promise<ConsoleEntry> {
  const id = ++counter;
  const refuse = (text: string): ConsoleEntry => ({ id, command: line, text, ok: false, ms: 0 });
  const parsed = splitCommand(line);
  if (!parsed.ok) return refuse(tr(parsed.error));
  if (parsed.args.length === 0) return refuse(tr('Nothing to run.'));
  const c = classify(parsed.args);
  if (c.kind === 'unsupported') return refuse(c.reason ?? tr('{0} cannot run in the console.', c.name.toUpperCase()));
  if (policy.readOnly) {
    const problem = readOnlyProblem(parsed.args);
    if (problem) return refuse(problem);
  } else if (c.kind === 'dangerous') {
    if (!(await policy.confirm('dangerous', tr('{0} can lose data or change how the server works.\n\n{1}', c.name.toUpperCase(), line)))) return refuse(tr('Cancelled.'));
  } else if (c.kind === 'write' && policy.confirmWrites) {
    if (!(await policy.confirm('write', line))) return refuse(tr('Cancelled.'));
  }
  if (c.heavy && !(await policy.confirm('heavy', tr('{0} goes through every key and holds the server until it is done. On a big database use SCAN, or search in the tree.\n\n{1}', c.name.toUpperCase(), line)))) return refuse(tr('Cancelled.'));
  const started = performance.now();
  try {
    const reply = await session.call(db, parsed.args, 120_000);
    return { id, command: line, text: showReply(c, parsed.args, reply), ok: true, ms: Math.round(performance.now() - started), data: replyToData(reply) };
  } catch (err) {
    const message = err instanceof RedisError ? err.message : err instanceof Error ? err.message : String(err);
    return { id, command: line, text: tr('(error) {0}', message), ok: false, ms: Math.round(performance.now() - started) };
  }
}
