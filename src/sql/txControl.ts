// Transactions of an SQL editor, as words: what each engine says to begin, commit and roll back, how to ask it whether one is open, and how to
// read the statements an editor ran to know what they did to it. Pure.
import type { EngineKind } from '../worker/protocol.ts';
import { cleanStatement } from './plan.ts';

export type TxMode = 'auto' | 'manual';
/** `failed`: PostgreSQL refuses everything until the transaction is rolled back. */
export type TxState = 'none' | 'open' | 'failed';

/** What begins a transaction. Oracle has no statement for it: one begins with the first change. */
export const BEGIN: Record<EngineKind, string | undefined> = { pg: 'BEGIN', mssql: 'BEGIN TRANSACTION', mysql: 'START TRANSACTION', sqlite: 'BEGIN', oracle: undefined };
export const COMMIT: Record<EngineKind, string> = { pg: 'COMMIT', mssql: 'COMMIT TRANSACTION', mysql: 'COMMIT', sqlite: 'COMMIT', oracle: 'COMMIT' };
export const ROLLBACK: Record<EngineKind, string> = { pg: 'ROLLBACK', mssql: 'ROLLBACK TRANSACTION', mysql: 'ROLLBACK', sqlite: 'ROLLBACK', oracle: 'ROLLBACK' };

/**
 * A query that says whether the connection is in a transaction, for the engines that can (the answer is `1`, `t` or `true` when it is).
 * PostgreSQL has none: it says so itself after every statement (see `QuerySession.transactionState`).
 */
export const PROBE: Partial<Record<EngineKind, string>> = {
  mssql: 'SELECT CASE WHEN @@TRANCOUNT > 0 THEN 1 ELSE 0 END',
  oracle: 'SELECT CASE WHEN DBMS_TRANSACTION.LOCAL_TRANSACTION_ID IS NULL THEN 0 ELSE 1 END FROM dual',
};

export const isYes = (value: string | null): boolean => value !== null && /^(1|t|true)$/i.test(value.trim());

/** What a statement does to the transaction by its words, for the engines that cannot be asked: `begin`, `end`, or nothing. */
export function transactionWord(engine: EngineKind, sql: string): 'begin' | 'end' | undefined {
  const text = cleanStatement(sql.replace(/^(\s|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '')).toLowerCase();
  if (/^(commit|end|abort)(\s+(work|transaction|tran))?(\s+and\s+(no\s+)?chain)?$/.test(text)) return 'end';
  if (/^rollback(\s+(work|transaction|tran))?$/.test(text)) return 'end';
  if (/^start\s+transaction\b/.test(text)) return 'begin';
  // `BEGIN` is a block in Oracle (PL/SQL) and `BEGIN … END` a batch in SQL Server: only the forms that are the statement count
  if (engine !== 'oracle' && /^begin(\s+(work|transaction|tran|deferred|immediate|exclusive))?(\s+(isolation\s+level|read|not\s+deferrable|deferrable).*)?$/.test(text)) return 'begin';
  return undefined;
}

/** Whether the statement ends the transaction by itself: in MySQL and Oracle a DDL statement commits. */
export const commitsByItself = (engine: EngineKind, sql: string): boolean =>
  (engine === 'mysql' || engine === 'oracle') && /^(create|alter|drop|truncate|rename|grant|revoke|comment|analyze|flush|lock\s+tables)\b/i.test(cleanStatement(sql.replace(/^(\s|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '')));

/** Follows the words of what ran, for an engine that cannot be asked. `start` is how it was before. */
export function followWords(engine: EngineKind, start: TxState, ran: string[]): TxState {
  let state = start;
  for (const sql of ran) {
    const word = transactionWord(engine, sql);
    if (word === 'begin') state = 'open';
    else if (word === 'end') state = 'none';
    else if (commitsByItself(engine, sql)) state = 'none';
  }
  return state;
}

/** Whether any of what ran is about transactions (so that an editor that is not keeping one asks the server what happened). */
export const mentionsTransactions = (engine: EngineKind, ran: string[]): boolean => ran.some((sql) => transactionWord(engine, sql) !== undefined);

export const modeLabel = (mode: TxMode): string => (mode === 'manual' ? 'Manual commit' : 'Auto-commit');
