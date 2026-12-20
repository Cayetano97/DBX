// The account of one run of a script, folded from the events the worker reports. The host keeps one per SQL editor and
// the results page keeps one for the editor it shows: both apply the same events with the same functions, so a page that
// is rebuilt (the panel was hidden) is given the snapshot and carries on. Pure: no VS Code, no DOM.
import type { ColumnInfo, QueryError, QueryEvent, RunSummary } from '../worker/protocol.ts';
import { summarize } from './split.ts';

export type RunStatus = 'running' | 'done' | 'cancelled' | 'failed';

export interface SetModel {
  id: number;
  statement: number;
  columns: ColumnInfo[];
  rows: number;
  done: boolean;
  /** A limit stopped the rows. */
  truncated?: 'rows' | 'bytes';
}

export interface StatementModel {
  index: number;
  /** One line of what it says. */
  text: string;
  status: RunStatus;
  ms?: number;
  command?: string;
  affected?: number;
}

export interface MessageModel {
  statement: number;
  text: string;
  severity: 'info' | 'error';
}

export interface RunModel {
  id: number;
  status: RunStatus;
  /** Date.now() when it started: the page counts the time itself while it runs. */
  startedAt: number;
  /** Total time, once it is over. */
  ms?: number;
  statements: StatementModel[];
  sets: SetModel[];
  messages: MessageModel[];
  error?: QueryError & { statement: number };
}

export function startRun(id: number, startedAt: number): RunModel {
  return { id, status: 'running', startedAt, statements: [], sets: [], messages: [] };
}

/** Folds one worker event into the run. */
export function applyEvent(run: RunModel, event: QueryEvent): void {
  switch (event.kind) {
    case 'statement':
      run.statements[event.statement] = { index: event.statement, text: summarize(event.text), status: 'running' };
      break;
    case 'columns':
      run.sets[event.set] = { id: event.set, statement: event.statement, columns: event.columns, rows: 0, done: false };
      break;
    case 'types': {
      const set = run.sets[event.set];
      if (set) set.columns = event.columns;
      break;
    }
    case 'rows': {
      const set = run.sets[event.set];
      if (set) set.rows = event.rows;
      break;
    }
    case 'set-done': {
      const set = run.sets[event.set];
      if (set) {
        set.rows = event.rows;
        set.done = true;
        set.truncated = event.truncated;
      }
      break;
    }
    case 'message':
      run.messages.push({ statement: event.statement, text: event.text, severity: event.severity });
      break;
    case 'statement-done': {
      const statement = run.statements[event.statement];
      if (statement) Object.assign(statement, { status: 'done', ms: event.ms, command: event.command, affected: event.affected });
      break;
    }
  }
}

/** The run is over: how it ended, and which statement that was about. */
export function finishRun(run: RunModel, summary: RunSummary): void {
  run.status = summary.status;
  run.ms = summary.ms;
  run.error = summary.error;
  for (const set of run.sets) if (set && !set.done) set.done = true;
  if (summary.status === 'failed' && summary.error) {
    const statement = run.statements[summary.error.statement];
    if (statement) statement.status = 'failed';
  } else if (summary.status === 'cancelled') {
    const last = run.statements[run.statements.length - 1];
    if (last) last.status = 'cancelled';
  }
  for (const statement of run.statements) if (statement && statement.status === 'running') statement.status = 'done';
}

/** What the page shows first when it has just been given the run: the first result set, or the messages when there is none. */
export const firstTab = (run: RunModel): number | 'messages' => (run.sets.length > 0 ? run.sets[0].id : 'messages');

/** The text under the results: how the run is going or how it went. */
import { tr } from '../shared/translate.ts';

export function describeRun(run: RunModel, elapsedMs: number): string {
  const time = formatDuration(run.ms ?? elapsedMs);
  const sets = run.sets.length;
  const rows = run.sets.reduce((sum, set) => sum + (set?.rows ?? 0), 0);
  switch (run.status) {
    case 'running':
      return tr('Running… {0}', time);
    case 'cancelled':
      return tr('Cancelled after {0}', time);
    case 'failed':
      return tr('Failed after {0}', time);
    case 'done': {
      if (sets === 0) return tr('Completed in {0}', time);
      const count = tr('{0} {1}', rows.toLocaleString('en'), tr(rows === 1 ? 'row' : 'rows'));
      return sets === 1 ? tr('{0} in {1}', count, time) : tr('{0} result sets, {1} in {2}', sets, count, time);
    }
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes} min ${Math.round((ms - minutes * 60_000) / 1000)} s`;
}
