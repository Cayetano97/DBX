// The dev databases of the engines that came after PostgreSQL and SQL Server. Each module looks for its own container (or file) and
// returns the targets that are there; the shared suites (engine, write, views, export, query...) run against every one of them.
import type { Target } from '../helpers.ts';
import { mysqlTargets } from './mysql.ts';
import { oracleTargets } from './oracle.ts';
import { sqliteTargets } from './sqlite.ts';

export async function moreTargets(env: Record<string, string>): Promise<Target[]> {
  return [...(await mysqlTargets(env)), ...(await sqliteTargets(env)), ...(await oracleTargets(env))];
}
