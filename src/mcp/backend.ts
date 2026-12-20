import { tr } from '../shared/translate.ts';
// What the MCP tools do against the real databases, through the calls of the connection manager that a run needs (so it is tested on real servers
// without VS Code). A query runs on a connection of its own, in a read-only transaction where the engine has one and rolled back whatever happens, is
// stopped at a time limit and at a row limit, and the connection is closed after it.
import { createTableScript } from '../ddl/script.ts';
import type { TableDef } from '../ddl/model.ts';
import { fetchPlan, planText } from '../sql/planFetch.ts';
import { setOf, withRun, type QueryDb } from '../sql/queryRun.ts';
import type { ObjectInfo } from '../worker/protocol.ts';
import type { McpBackend, McpConnection } from './core.ts';
import { readOnlyUnits } from './guard.ts';

export interface McpDb extends QueryDb {
  schemas(conn: string): Promise<{ name: string }[]>;
  objects(conn: string, schema: string): Promise<ObjectInfo[]>;
  tableDefinition(conn: string, schema: string, table: string): Promise<TableDef>;
}

export interface BackendDeps {
  db: McpDb;
  /** The connections the person allowed, as they are now: asked on every call, so a change takes effect at once. */
  allowed(): McpConnection[];
  audit(line: string): void;
  /** Queries running at the same time, at most; the others wait their turn. */
  concurrency?: number;
}

/** A queue for the number of queries that may run at once. */
class Gate {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.free = limit;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/** The text of an error for the model: the first lines of what the server said, without the stack of ours. */
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createBackend(deps: BackendDeps): McpBackend {
  const gate = new Gate(deps.concurrency ?? 3);
  const { db } = deps;

  return {
    connections: () => deps.allowed(),
    audit: deps.audit,
    schemas: async (conn) => (await db.schemas(conn.id)).map((s) => s.name),
    tables: async (conn, schema) => (await db.objects(conn.id, schema)).map((o) => ({ name: o.name, kind: o.kind, estimatedRows: o.estimatedRows })),
    describe: async (conn, schema, table) => createTableScript(await db.tableDefinition(conn.id, schema, table), conn.engine),
    explain: async (conn, statement) => planText(await fetchPlan(db, conn, statement, false)),
    query: (conn, statement, limits) =>
      gate.run(async () => {
        const { units, pick } = readOnlyUnits(conn.engine, statement);
        const started = performance.now();
        return withRun(db, conn.id, units, { maxRows: limits.maxRows, maxBytes: 64 * 1_048_576, maxCellChars: 1_000_000 }, limits.timeoutMs, async (run) => {
          if (run.timedOut) throw new Error(tr('The query took longer than {0} s and was stopped. Make it cheaper: filter more, or aggregate.', Math.round(limits.timeoutMs / 1000)));
          if (run.summary.status === 'failed') throw new Error(reason(run.summary.error?.message));
          if (run.summary.status === 'cancelled') throw new Error(tr('The query was cancelled.'));
          const set = setOf(run.sets, pick);
          const ms = performance.now() - started;
          if (!set) return { columns: [], rows: [], truncated: false, ms };
          return { columns: set.columns, rows: await run.rows(set), truncated: set.truncated !== undefined, ms };
        });
      }),
  };
}
