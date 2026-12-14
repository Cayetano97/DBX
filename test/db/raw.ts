// A plain connection for tests to set up data and to look at the database without going through the code under test.
import pg from 'pg';
import { Connection, Request, TYPES } from 'tedious';
import type { ConnectionConfig } from '../../src/worker/protocol.ts';

export interface Raw {
  run(sql: string, params?: (string | null)[]): Promise<void>;
  /** Every value as text (cast in SQL for anything whose JavaScript form is not the database's). */
  rows(sql: string): Promise<(string | null)[][]>;
  close(): Promise<void>;
}

export async function rawPg(config: ConnectionConfig): Promise<Raw> {
  const client = new pg.Client({ host: config.host, port: config.port, user: config.user, password: config.password, database: config.database });
  client.on('error', () => {});
  await client.connect();
  return {
    async run(sql, params = []) {
      await client.query(sql, params);
    },
    async rows(sql) {
      const res = await client.query({ text: sql, rowMode: 'array' });
      return (res.rows as unknown[][]).map((row) => row.map((v) => (v === null ? null : String(v))));
    },
    async close() {
      await client.end().catch(() => {});
    },
  };
}

export async function rawMssql(config: ConnectionConfig): Promise<Raw> {
  const connection = new Connection({
    server: config.host,
    authentication: { type: 'default', options: { userName: config.user, password: config.password } },
    options: { port: config.port, database: config.database, encrypt: true, trustServerCertificate: true, rowCollectionOnRequestCompletion: false, useUTC: true, requestTimeout: 120_000 },
  });
  connection.on('error', () => {});
  await new Promise<void>((resolve, reject) => connection.connect((err) => (err ? reject(err) : resolve())));
  let tail: Promise<unknown> = Promise.resolve();
  const exec = (sql: string, params: (string | null)[] = []) => {
    const result = tail.then(
      () =>
        new Promise<(string | null)[][]>((resolve, reject) => {
          const out: (string | null)[][] = [];
          const request = new Request(sql, (err) => (err ? reject(err) : resolve(out)));
          params.forEach((p, i) => request.addParameter(`p${i + 1}`, TYPES.NVarChar, p));
          request.on('row', (columns: { value: unknown }[]) => out.push(columns.map((c) => (c.value === null ? null : String(c.value)))));
          // Without parameters, a plain batch: BEGIN TRANSACTION and SET only mean something outside sp_executesql.
          if (params.length === 0) connection.execSqlBatch(request);
          else connection.execSql(request);
        }),
    );
    tail = result.catch(() => {});
    return result;
  };
  return {
    async run(sql, params) {
      await exec(sql, params);
    },
    rows: (sql) => exec(sql),
    close: () => new Promise<void>((resolve) => (connection.once('end', () => resolve()), connection.close(), setTimeout(resolve, 1000))),
  };
}
