// Tells a statement that only reads from one that may change something, for the connections that ask before changing anything.
// It reads the first words, not the whole grammar, and when in doubt it says "changes": an extra question is cheap, a missed one is not.

/** The text with comments and the insides of strings and quoted names taken out, so that words in them are not read as SQL. */
function bare(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; ) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (two === '/*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      out += `${c}${c}`;
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const WRITES = /\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|exec|execute|call|into|replace|upsert|copy|vacuum|reindex|analyze|attach|detach)\b/i;

/** True when the statement can only read (and set up the session), so a connection that asks before writing does not ask. */
export function isReadOnlyStatement(sql: string): boolean {
  const text = bare(sql).trim().replace(/^[(\s;]+/, '');
  const first = /^[a-z_]+/i.exec(text)?.[0].toLowerCase();
  switch (first) {
    case 'select':
    case 'values':
    case 'table':
    case 'show':
    case 'describe':
    case 'desc':
    case 'use':
    case 'set':
      // `SELECT … INTO` creates a table in SQL Server, and `SELECT nextval(…)` is left alone: it is a read.
      return first !== 'select' || !/\binto\b/i.test(text);
    case 'with':
      return !WRITES.test(text);
    case 'explain':
      // EXPLAIN ANALYZE runs the statement it explains.
      return !/\banaly[sz]e\b/i.test(text);
    case 'pragma':
      return !text.includes('=') && !/\(/.test(text);
    default:
      return false;
  }
}
