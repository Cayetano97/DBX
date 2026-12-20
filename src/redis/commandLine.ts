import { tr } from '../shared/translate.ts';
// Reading what is typed in the console the way redis-cli does: words split by spaces, "double quotes" with escapes (\n \r \t \b \a \xHH \" \\), 'single
// quotes' where only \' is an escape, and `#` or `//` lines are comments. The arguments come out as bytes: a \xHH is a byte, not a character, so binary
// values can be written. Pure.

export type CommandResult = { ok: true; args: Buffer[] } | { ok: false; error: string };

const HEX = /^[0-9a-fA-F]$/;

/** One line as the arguments of a command. */
export function splitCommand(line: string): CommandResult {
  const args: Buffer[] = [];
  let i = 0;
  const n = line.length;
  const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  for (;;) {
    while (i < n && isSpace(line[i])) i++;
    if (i >= n) break;
    const bytes: number[] = [];
    const push = (text: string): void => {
      for (const b of Buffer.from(text, 'utf8')) bytes.push(b);
    };
    const c = line[i];
    if (c === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const ch = line[i];
        if (ch === '\\') {
          const next = line[i + 1];
          if (next === 'x' && i + 3 < n + 0 && HEX.test(line[i + 2] ?? '') && HEX.test(line[i + 3] ?? '')) {
            bytes.push(parseInt(line.slice(i + 2, i + 4), 16));
            i += 4;
            continue;
          }
          const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, a: 7 };
          if (next !== undefined && next in map) bytes.push(map[next]);
          else if (next !== undefined) push(next);
          i += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          i++;
          break;
        }
        push(ch);
        i++;
      }
      if (!closed) return { ok: false, error: tr('Unbalanced quotes: a double quote is not closed.') };
      // a closing quote has to be followed by a space or the end
      if (i < n && !isSpace(line[i])) return { ok: false, error: tr('A closing quote must be followed by a space.') };
    } else if (c === "'") {
      i++;
      let closed = false;
      while (i < n) {
        const ch = line[i];
        if (ch === '\\' && line[i + 1] === "'") {
          push("'");
          i += 2;
          continue;
        }
        if (ch === "'") {
          closed = true;
          i++;
          break;
        }
        push(ch);
        i++;
      }
      if (!closed) return { ok: false, error: tr('Unbalanced quotes: a single quote is not closed.') };
      if (i < n && !isSpace(line[i])) return { ok: false, error: tr('A closing quote must be followed by a space.') };
    } else {
      while (i < n && !isSpace(line[i])) {
        // a quote in the middle of a bare word is part of the word
        push(line[i]);
        i++;
      }
    }
    args.push(Buffer.from(bytes));
  }
  return { ok: true, args };
}

/** The commands of a console text, one a line, with the line each came from; blank lines and comments are left out. */
export function readScript(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const t = raw.trim();
    if (t === '' || t.startsWith('#') || t.startsWith('//')) return;
    out.push({ line: index + 1, text: t });
  });
  return out;
}
