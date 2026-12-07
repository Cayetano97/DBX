// A tolerant SQL tokenizer: one pass, never throws, never rejects text. An unterminated string or comment simply runs to
// the end. It knows just enough lexical structure (strings, quoted identifiers, comments, dollar quoting) to tell where
// the real punctuation is; what the words mean is for the callers. What differs between the engines is in `dialect.ts`.
// Pure: no VS Code, no database.
import { dialectInfo, type Dialect } from './dialect.ts';

export type { Dialect };

export type TokenKind = 'word' | 'number' | 'string' | 'quoted' | 'comment' | 'punct';

export interface Token {
  kind: TokenKind;
  /** Offsets into the text: `[start, end)`. */
  start: number;
  end: number;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 0xa0 || c === 0xfeff;

function wordStart(c: number, at: boolean): boolean {
  if (isLetter(c) || c === 95 || c >= 0x80) return true;
  return at && (c === 64 || c === 35); // @variable, #temp (SQL Server)
}

function wordPart(c: number, at: boolean): boolean {
  return isLetter(c) || isDigit(c) || c === 95 || c === 36 || c >= 0x80 || (at && (c === 64 || c === 35));
}

/** The end of a quoted run that starts at `start` (the opening quote): a doubled closing quote is an escaped one. */
function quotedEnd(text: string, start: number, close: number, backslash: boolean): number {
  const n = text.length;
  let i = start + 1;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (backslash && c === 92) {
      i += 2;
      continue;
    }
    if (c === close) {
      if (text.charCodeAt(i + 1) === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return n;
}

/** Where a block comment starting at `start` ends; they nest in PostgreSQL and SQL Server, and do not in the other engines. */
function blockCommentEnd(text: string, start: number, nested: boolean): number {
  const n = text.length;
  let depth = 1;
  let i = start + 2;
  while (i < n && depth > 0) {
    const c = text.charCodeAt(i);
    if (nested && c === 47 && text.charCodeAt(i + 1) === 42) {
      depth++;
      i += 2;
    } else if (c === 42 && text.charCodeAt(i + 1) === 47) {
      depth--;
      i += 2;
    } else i++;
  }
  return i;
}

/** `$tag$` or `$$` at `start`, as the tag (with its dollars); undefined when the dollar is something else (`$1`). */
function dollarTag(text: string, start: number): string | undefined {
  let j = start + 1;
  const first = text.charCodeAt(j);
  if (isDigit(first)) return undefined;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (isLetter(c) || c === 95 || c >= 0x80 || (j > start + 1 && isDigit(c))) j++;
    else break;
  }
  return text.charCodeAt(j) === 36 ? text.slice(start, j + 1) : undefined;
}

/** The end of an Oracle alternative-quoted string (`q'[...]'`) whose `q` is at `start`; undefined when it is not one. */
function alternativeQuoteEnd(text: string, start: number): number | undefined {
  if (text.charCodeAt(start + 1) !== 39) return undefined;
  const open = text[start + 2];
  if (open === undefined || /\s/.test(open)) return undefined;
  const close = ({ '[': ']', '{': '}', '(': ')', '<': '>' } as Record<string, string>)[open] ?? open;
  const end = text.indexOf(`${close}'`, start + 3);
  return end === -1 ? text.length : end + 2;
}

export function tokenize(text: string, dialect: Dialect): Token[] {
  const info = dialectInfo(dialect);
  const tokens: Token[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    const start = i;
    const next = text.charCodeAt(i + 1);
    if ((c === 45 && next === 45 && (!info.dashNeedsSpace || start + 2 >= n || isSpace(text.charCodeAt(start + 2)))) || (c === 35 && info.hashComment)) {
      i += c === 35 ? 1 : 2;
      while (i < n && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
      tokens.push({ kind: 'comment', start, end: i });
    } else if (c === 47 && next === 42) {
      i = blockCommentEnd(text, i, info.nestedComments);
      tokens.push({ kind: 'comment', start, end: i });
    } else if (c === 39) {
      i = quotedEnd(text, i, 39, info.backslashEscapes);
      tokens.push({ kind: 'string', start, end: i });
    } else if (c === 34) {
      i = quotedEnd(text, i, 34, !info.doubleQuotedIsName && info.backslashEscapes);
      tokens.push({ kind: info.doubleQuotedIsName ? 'quoted' : 'string', start, end: i });
    } else if (c === 96 && info.backtickQuoted) {
      i = quotedEnd(text, i, 96, false);
      tokens.push({ kind: 'quoted', start, end: i });
    } else if ((c === 81 || c === 113) && info.alternativeQuoting && alternativeQuoteEnd(text, i) !== undefined) {
      i = alternativeQuoteEnd(text, i)!;
      tokens.push({ kind: 'string', start, end: i });
    } else if (c === 91 && info.bracketQuoted) {
      // [name]: only the closing bracket is doubled to escape it
      let j = i + 1;
      while (j < n) {
        if (text.charCodeAt(j) === 93) {
          if (text.charCodeAt(j + 1) === 93) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      i = j;
      tokens.push({ kind: 'quoted', start, end: i });
    } else if (c === 36 && info.dollarQuoting) {
      const tag = dollarTag(text, i);
      if (tag) {
        const close = text.indexOf(tag, i + tag.length);
        i = close === -1 ? n : close + tag.length;
        tokens.push({ kind: 'string', start, end: i });
      } else {
        i++;
        while (i < n && isDigit(text.charCodeAt(i))) i++;
        tokens.push({ kind: 'word', start, end: i }); // $1
      }
    } else if ((c === 69 || c === 101) && next === 39 && info.eStrings) {
      i = quotedEnd(text, i + 1, 39, true); // E'...' reads backslash escapes
      tokens.push({ kind: 'string', start, end: i });
    } else if (isDigit(c) || (c === 46 && isDigit(next))) {
      i++;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (isLetter(d) || isDigit(d) || d === 46 || d === 95) i++;
        else if ((d === 43 || d === 45) && (text.charCodeAt(i - 1) | 32) === 101 && !/^0x/i.test(text.slice(start, start + 2))) i++; // 1e+5
        else break;
      }
      tokens.push({ kind: 'number', start, end: i });
    } else if (wordStart(c, info.atWords)) {
      i++;
      while (i < n && wordPart(text.charCodeAt(i), info.atWords)) i++;
      tokens.push({ kind: 'word', start, end: i });
    } else {
      i++;
      tokens.push({ kind: 'punct', start, end: i });
    }
  }
  return tokens;
}

/** The text of a token in upper case: how keywords are compared. */
export const upper = (text: string, token: Token): string => text.slice(token.start, token.end).toUpperCase();
