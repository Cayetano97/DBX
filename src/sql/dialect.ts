// What differs between the SQL of the engines, in one place: how names are quoted and folded, how parameters are marked, which
// lexical forms the tokenizer must know, how a script is cut into the pieces that are sent. Everything here is pure (no VS Code,
// no driver), so the page, the host, the worker and the tests share it. Code that needs to know "which engine" should ask this
// table a question (`info(dialect).fold`) rather than compare with 'pg' or 'mssql': that is how a new engine gets added.

export type Dialect = 'pg' | 'mssql' | 'mysql' | 'sqlite' | 'oracle';

export const DIALECTS: readonly Dialect[] = ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'];

/** How a script is cut into the units that are sent to the server. */
export type ScriptMode =
  /** One statement at a time, cut at `;` (not inside parentheses or BEGIN ... END). */
  | 'statements'
  /** SQL Server: batches, cut at `GO` lines (a batch is the scope of its variables). */
  | 'batches'
  /** MySQL and MariaDB: statements cut at `;`, or at whatever a `DELIMITER` line says (stored programs have `;` inside). */
  | 'delimiter'
  /** Oracle: statements cut at `;`, but a PL/SQL unit (BEGIN, DECLARE, CREATE PROCEDURE...) goes on until a line with only `/`. */
  | 'plsql';

export interface DialectInfo {
  /** The engine's name for people. */
  label: string;
  /** What an unquoted name becomes: lower case (PostgreSQL), upper case (Oracle), or it is kept and compared without regard to case. */
  fold: 'lower' | 'upper' | 'keep';
  /** Whether names that differ only in case are different objects (so a lookup must be exact). PostgreSQL and Oracle, once quoted. */
  caseSensitiveQuoted: boolean;
  /** `$1`, `@p1`, `?`, `:p1`: the marker of the n-th parameter of a statement (1-based). */
  param(n: number): string;
  /** Parameters are told apart by their number (`$1`) rather than by their order (`?`). */
  numberedParams: boolean;
  /** A name quoted whatever it looks like. */
  quote(name: string): string;
  /** The word for a quoted string that needs a marker for non-ASCII text (`N'...'` in SQL Server); empty for the rest. */
  nationalPrefix: string;
  // ---- lexical forms the tokenizer knows ----
  /** `"x"` is an identifier (PostgreSQL, SQL Server, SQLite, Oracle) rather than a string (MySQL's default). */
  doubleQuotedIsName: boolean;
  /** `[x]` quotes a name (SQL Server, and SQLite for compatibility). */
  bracketQuoted: boolean;
  /** `` `x` `` quotes a name (MySQL, MariaDB, and SQLite for compatibility). */
  backtickQuoted: boolean;
  /** A backslash inside '...' escapes the next character (MySQL). */
  backslashEscapes: boolean;
  /** `# comment` runs to the end of the line (MySQL). */
  hashComment: boolean;
  /** `--` only starts a comment when a space (or the end of the text) follows it (MySQL: `1--1` is 1 + 1). */
  dashNeedsSpace: boolean;
  /** `E'...'` is a string that reads backslash escapes (PostgreSQL). */
  eStrings: boolean;
  /** A block comment may contain another one (PostgreSQL, SQL Server); in the rest the first closing mark ends it. */
  nestedComments: boolean;
  /** `$tag$ ... $tag$` is one string (PostgreSQL). */
  dollarQuoting: boolean;
  /** `@x` and `#x` are words (SQL Server variables and temporary tables). */
  atWords: boolean;
  /** `q'[...]'` and `Q'{...}'` are strings (Oracle). */
  alternativeQuoting: boolean;
  scriptMode: ScriptMode;
  /** How the first rows of a query are asked for: `LIMIT n`, `TOP (n)` or `FETCH FIRST n ROWS ONLY`. */
  limit: 'limit' | 'top' | 'fetch';
  /** `(a, b) >= (1, 2)` works (PostgreSQL, MySQL, SQLite); SQL Server and Oracle need the expanded form. */
  rowValues: boolean;
  /** What stands for a row's physical address, to tell rows of a table with no key apart; empty when there is none to use. */
  rowId: string;
  /** A statement may run with the semicolon that ends it (Oracle refuses one on a plain statement). */
  semicolonOk: boolean;
  /** Whether `RETURNING` or `OUTPUT` is how a statement gives back what it changed. */
  returning: 'returning' | 'output' | 'none';
}

const doubled = (name: string, quote: string): string => `${quote}${name.replaceAll(quote, quote + quote)}${quote}`;

const PG: DialectInfo = {
  label: 'PostgreSQL',
  fold: 'lower',
  caseSensitiveQuoted: true,
  param: (n) => `$${n}`,
  numberedParams: true,
  quote: (name) => doubled(name, '"'),
  nationalPrefix: '',
  doubleQuotedIsName: true,
  bracketQuoted: false,
  backtickQuoted: false,
  backslashEscapes: false,
  hashComment: false,
  dashNeedsSpace: false,
  eStrings: true,
  nestedComments: true,
  dollarQuoting: true,
  atWords: false,
  alternativeQuoting: false,
  scriptMode: 'statements',
  limit: 'limit',
  rowValues: true,
  rowId: 'ctid',
  semicolonOk: true,
  returning: 'returning',
};

const MSSQL: DialectInfo = {
  label: 'SQL Server',
  fold: 'keep',
  caseSensitiveQuoted: false,
  param: (n) => `@p${n}`,
  numberedParams: true,
  quote: (name) => `[${name.replaceAll(']', ']]')}]`,
  nationalPrefix: 'N',
  doubleQuotedIsName: true,
  bracketQuoted: true,
  backtickQuoted: false,
  backslashEscapes: false,
  hashComment: false,
  dashNeedsSpace: false,
  eStrings: false,
  nestedComments: true,
  dollarQuoting: false,
  atWords: true,
  alternativeQuoting: false,
  scriptMode: 'batches',
  limit: 'top',
  rowValues: false,
  rowId: '',
  semicolonOk: true,
  returning: 'output',
};

const MYSQL: DialectInfo = {
  label: 'MySQL',
  fold: 'keep',
  caseSensitiveQuoted: false,
  param: () => '?',
  numberedParams: false,
  quote: (name) => doubled(name, '`'),
  nationalPrefix: '',
  doubleQuotedIsName: false,
  bracketQuoted: false,
  backtickQuoted: true,
  backslashEscapes: true,
  hashComment: true,
  dashNeedsSpace: true,
  eStrings: false,
  nestedComments: false,
  dollarQuoting: false,
  atWords: false,
  alternativeQuoting: false,
  scriptMode: 'delimiter',
  limit: 'limit',
  rowValues: true,
  rowId: '',
  semicolonOk: true,
  returning: 'none',
};

const SQLITE: DialectInfo = {
  label: 'SQLite',
  fold: 'keep',
  caseSensitiveQuoted: false,
  param: () => '?',
  numberedParams: false,
  quote: (name) => doubled(name, '"'),
  nationalPrefix: '',
  doubleQuotedIsName: true,
  bracketQuoted: true,
  backtickQuoted: true,
  backslashEscapes: false,
  hashComment: false,
  dashNeedsSpace: false,
  eStrings: false,
  nestedComments: false,
  dollarQuoting: false,
  atWords: false,
  alternativeQuoting: false,
  scriptMode: 'statements',
  limit: 'limit',
  rowValues: true,
  rowId: 'rowid',
  semicolonOk: true,
  returning: 'returning',
};

const ORACLE: DialectInfo = {
  label: 'Oracle',
  fold: 'upper',
  caseSensitiveQuoted: true,
  param: (n) => `:p${n}`,
  numberedParams: true,
  quote: (name) => doubled(name, '"'),
  nationalPrefix: '',
  doubleQuotedIsName: true,
  bracketQuoted: false,
  backtickQuoted: false,
  backslashEscapes: false,
  hashComment: false,
  dashNeedsSpace: false,
  eStrings: false,
  nestedComments: false,
  dollarQuoting: false,
  atWords: false,
  alternativeQuoting: true,
  scriptMode: 'plsql',
  limit: 'fetch',
  rowValues: false,
  rowId: 'ROWID',
  semicolonOk: false,
  returning: 'returning',
};

const TABLE: Record<Dialect, DialectInfo> = { pg: PG, mssql: MSSQL, mysql: MYSQL, sqlite: SQLITE, oracle: ORACLE };

export const dialectInfo = (dialect: Dialect): DialectInfo => TABLE[dialect];

/** A name quoted whatever it looks like, the way the engine writes it. */
export const quoteIdent = (dialect: Dialect, name: string): string => TABLE[dialect].quote(name);

/**
 * A reference to a column or to the row address that a query can order by: names are quoted, except the pseudo-column that stands for
 * a row's physical address (Oracle's ROWID cannot be quoted), which is left as it is.
 */
export function quoteRef(dialect: Dialect, name: string, qualifier = ''): string {
  const prefix = qualifier ? `${qualifier}.` : '';
  const rowId = TABLE[dialect].rowId;
  // a pseudo-column is only that when the table has no column of the name: callers pass it as a tie breaker for tables with no key
  return rowId !== '' && name === rowId && dialect === 'oracle' ? `${prefix}${rowId}` : `${prefix}${TABLE[dialect].quote(name)}`;
}

/** The marker of the n-th parameter. */
export const paramMarker = (dialect: Dialect, n: number): string => TABLE[dialect].param(n);

/**
 * A `--` comment with this text. The text often has names or values in it that come from the database, and they can have a
 * line break: what followed it would be out of the comment, a statement of the script written by whoever named the column.
 * Every run of white space becomes one space.
 */
export const commentLine = (text: string): string => `-- ${text.replace(/[\s\x85]+/g, ' ').trim()}`;

/** The same for a block comment: the text cannot close it (nor open another, which PostgreSQL nests). */
export const commentBlock = (text: string): string => `/* ${text.replace(/\*(?=\/)|\/(?=\*)/g, '$& ')} */`;

/** `SELECT <list> FROM <from>` for the first `n` rows, written the way the engine asks for them (no terminating semicolon). */
export function selectFirstRows(dialect: Dialect, list: string, from: string, n: number): string {
  switch (TABLE[dialect].limit) {
    case 'top':
      return `SELECT TOP (${n}) ${list} FROM ${from}`;
    case 'fetch':
      return `SELECT ${list} FROM ${from} FETCH FIRST ${n} ROWS ONLY`;
    default:
      return `SELECT ${list} FROM ${from} LIMIT ${n}`;
  }
}
