// Running units of SQL on a connection of its own and reading what they gave: what "Explain" and the MCP server do. The connection is opened for
// the run and closed after it (closing is what rolls back a transaction that is still open), and a time limit can stop it. It needs only the few
// calls of `QueryDb`, which the connection manager has, so it runs without VS Code. Pure of UI.
import type { QueryWorkerEvent, RunLimits, RunSummary } from '../worker/protocol.ts';

/** The part of the connection manager a run needs. */
export interface QueryDb {
  openQuery(conn: string): Promise<number>;
  runQuery(query: number, run: number, units: string[], limits: RunLimits): Promise<RunSummary>;
  cancelQuery(query: number): Promise<void>;
  queryRows(query: number, set: number, start: number, count: number): Promise<(string | null)[][]>;
  closeQuery(query: number): Promise<void>;
  onQueryEvent(listener: (event: QueryWorkerEvent) => void): { dispose(): unknown };
}

export interface CollectedSet {
  id: number;
  /** The unit (statement) that produced it. */
  statement: number;
  columns: string[];
  rows: number;
  /** A limit stopped the rows. */
  truncated?: 'rows' | 'bytes';
}

export interface RunResult {
  summary: RunSummary;
  sets: CollectedSet[];
  /** The time limit stopped it. */
  timedOut: boolean;
  /** All the rows kept of a result set, whole values. */
  rows(set: CollectedSet): Promise<(string | null)[][]>;
}

let serial = 2_000_000;

/** Opens a connection, runs the units, hands the outcome to `use` and closes the connection, whatever `use` does. */
export async function withRun<T>(db: QueryDb, conn: string, units: string[], limits: RunLimits, timeoutMs: number | undefined, use: (result: RunResult) => Promise<T>): Promise<T> {
  const query = await db.openQuery(conn);
  const run = ++serial;
  const sets: CollectedSet[] = [];
  let timedOut = false;
  const subscription = db.onQueryEvent((event) => {
    if (event.query !== query || event.run !== run) return;
    const data = event.data;
    if (data.kind === 'columns') sets[data.set] = { id: data.set, statement: data.statement, columns: data.columns.map((c) => c.name), rows: 0 };
    else if (data.kind === 'set-done' && sets[data.set]) Object.assign(sets[data.set], { rows: data.rows, truncated: data.truncated });
  });
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => ((timedOut = true), void db.cancelQuery(query)), timeoutMs);
  try {
    const summary = await db.runQuery(query, run, units, limits);
    return await use({ summary, sets: sets.filter(Boolean), timedOut, rows: (set) => db.queryRows(query, set.id, 0, set.rows) });
  } finally {
    if (timer) clearTimeout(timer);
    subscription.dispose();
    await db.closeQuery(query);
  }
}

/** The result set of the statement `pick` (the last one it made), or undefined when it made none. */
export const setOf = (sets: readonly CollectedSet[], pick: number): CollectedSet | undefined => sets.filter((s) => s.statement === pick).pop();
