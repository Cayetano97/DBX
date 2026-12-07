import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { devEnv } from '../../bench/env.ts';
import type { DbConnection, TableSession } from '../../src/worker/engine.ts';
import { connectMssql } from '../../src/worker/mssqlConnection.ts';
import { connectPg } from '../../src/worker/pgConnection.ts';
import type { ConnectionConfig, EngineKind } from '../../src/worker/protocol.ts';
import { rawMssql, rawPg, type Raw } from './raw.ts';
import { moreTargets } from './targets/index.ts';

export type { Raw };

export type TargetName = 'postgres' | 'sql server' | 'mysql' | 'mariadb' | 'mysql 8.0' | 'mariadb 10.11' | 'sqlite' | 'oracle' | 'oracle 21c';

export interface Target {
  name: TargetName;
  engine: EngineKind;
  /** The schema that holds bench_rows and that the connection starts in. */
  schema: string;
  /** The schema of the edge-case tables (dev/sql/*-edge-cases.sql). */
  edge: string;
  /** The schema the write tests rebuild (see sandbox.ts). */
  sandbox: string;
  password: string;
  /**
   * How to build and remove the sandbox, for the engines that are not PostgreSQL or SQL Server (those two are in sandbox.ts). The tables
   * are the same ones, in the engine's own SQL.
   */
  sandboxKit?: { reset(raw: Raw): Promise<void>; drop(raw: Raw): Promise<void> };
  /** The engine has DDL support (scripts, designer): the DDL suites run against it. */
  ddl?: boolean;
  /** How it is opened: what a thread of its own is given to open it again. */
  config?: ConnectionConfig;
  open(): Promise<DbConnection>;
  /** The same server as another user (same password). */
  openAs(user: string): Promise<DbConnection>;
  raw(): Promise<Raw>;
}

function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
  });
}

/** The targets of PostgreSQL and SQL Server, which the suites that are written in their SQL run against. */
export type ClassicTarget = Target & { name: 'postgres' | 'sql server' };

/** The two dev containers, or an empty list when they are not running (the tests then skip). */
export async function targets(): Promise<ClassicTarget[]> {
  let env: Record<string, string>;
  try {
    env = devEnv();
  } catch {
    return [];
  }
  const out: ClassicTarget[] = [];
  if (await reachable(55432)) {
    const config: ConnectionConfig = { engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' };
    out.push({ name: 'postgres', engine: 'pg', schema: 'public', edge: 'edge', sandbox: 'sandbox', ddl: true, password: config.password, config, open: () => connectPg(config), openAs: (user) => connectPg({ ...config, user }), raw: () => rawPg(config) });
  }
  if (await reachable(41433)) {
    const config: ConnectionConfig = { engine: 'mssql', host: '127.0.0.1', port: 41433, user: 'sa', password: env.DBX_MSSQL_PASSWORD, database: 'dbx', trustServerCertificate: true };
    out.push({ name: 'sql server', engine: 'mssql', schema: 'dbo', edge: 'edge', sandbox: 'sandbox', ddl: true, password: config.password, config, open: () => connectMssql(config), openAs: (user) => connectMssql({ ...config, user }), raw: () => rawMssql(config) });
  }
  return out;
}

/**
 * The dev databases of the engines that came after PostgreSQL and SQL Server (test/db/targets). They are not part of `targets()`: the
 * suites that ask for those two are written in their SQL; each newer engine has suites of its own (test/db/<engine>-*.test.ts).
 */
export async function extraTargets(): Promise<Target[]> {
  // SQLite needs no .env and no server; the other engines look for their password and stay out when there is none.
  let env: Record<string, string> = {};
  try {
    env = devEnv();
  } catch {
    // (no dev/.env: the engines that need a password are skipped)
  }
  try {
    return await moreTargets(env);
  } catch {
    return [];
  }
}

/** Positioning data builds in the background; until then every window comes from a plain OFFSET. */
export async function untilPositioned(session: TableSession, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await session.window(0, 1)).strategy === 'checkpoint') return;
    if (Date.now() > deadline) throw new Error('positioning never became ready');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Closed forms of the generated data in dev/sql/*-edge-cases.sql: row n (0-based) of each table in key order.
const REGIONS = ['af', 'ap', 'eu', 'sa', 'us'];

export function compositeRow(n: number): string[] {
  const tenant = Math.floor(n / 10_000) + 1;
  const region = REGIONS[Math.floor((n % 10_000) / 2000)];
  const seq = (n % 2000) + 1;
  return [String(tenant), region, String(seq), `p${tenant}${region}${seq}`];
}

export const gappyRow = (n: number): string[] => [String((n + 1) * 7), `v${n + 1}`];

export const uniqueRow = (n: number): string[] => [`c${String(n + 1).padStart(6, '0')}`, `label ${n + 1}`, String(n + 1)];

let textKeys: [string, number][] | undefined;
export function textKeyRow(n: number): string[] {
  textKeys ??= Array.from({ length: 20_000 }, (_, i) => [`K${createHash('md5').update(String(i + 1)).digest('hex')}`, i + 1] as [string, number]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return [textKeys[n][0], String(textKeys[n][1])];
}
