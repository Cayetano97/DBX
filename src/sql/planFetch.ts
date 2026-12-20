import { tr } from '../shared/translate.ts';
// Asks a server for the plan of a statement: sends what `explainAttempts` says on a connection of its own and reads the answer. No UI.
import type { EngineKind } from '../worker/protocol.ts';
import { explainAttempts, flatten, parsePlan, type Plan } from './plan.ts';
import { setOf, withRun, type QueryDb } from './queryRun.ts';

/** Asks the server for the plan; tries the next way of asking when the server does not know the one before (MariaDB has no FORMAT=TREE). */
export async function fetchPlan(db: QueryDb, profile: { id: string; engine: EngineKind }, statement: string, analyze: boolean): Promise<Plan> {
  let failure: Error | undefined;
  for (const attempt of explainAttempts(profile.engine, statement, analyze)) {
    try {
      return await withRun(db, profile.id, attempt.units, { maxRows: 100_000, maxBytes: 256 * 1_048_576, maxCellChars: 1_000_000 }, undefined, async (run) => {
        if (run.summary.status !== 'done') throw new Error(run.summary.error?.message ?? tr('The server did not give the plan.'));
        const set = setOf(run.sets, attempt.pick);
        if (!set) throw new Error(tr('The server did not answer with a plan for this statement.'));
        return parsePlan(profile.engine, attempt.kind, set.columns, await run.rows(set));
      });
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw failure ?? new Error(tr('The server did not give the plan.'));
}

/** A plan as indented text, one step a line: what a model or a log can read. */
export function planText(plan: Plan): string {
  const lines = flatten(plan).map(({ node, depth }) => {
    const facts = [
      node.cost !== undefined ? `cost ${Math.round(node.cost * 100) / 100}` : undefined,
      node.rows !== undefined ? `~${Math.round(node.rows)} rows` : undefined,
      node.actualRows !== undefined ? `${node.actualRows} rows really` : undefined,
      node.ms !== undefined ? `${Math.round(node.ms * 100) / 100} ms` : undefined,
    ].filter(Boolean);
    const extra = [...node.detail, ...node.warnings.map((w) => `WARNING: ${w}`)].map((d) => `${'  '.repeat(depth + 1)}· ${d}`);
    return [`${'  '.repeat(depth)}${node.name}${node.target ? ` on ${node.target}` : ''}${facts.length ? ` (${facts.join(', ')})` : ''}`, ...extra].join('\n');
  });
  return [...lines, ...plan.notes.map((n) => `NOTE: ${n}`)].join('\n');
}
