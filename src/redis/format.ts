import { tr } from '../shared/translate.ts';
// What a Redis reply looks like on screen. The console shows it as redis-cli does (`(integer) 5`, `1) "a"`, `(nil)`), a value in the key viewer is text
// when it is valid UTF-8 and hexadecimal when it is not, and a time to live is words. Pure.

export type Reply = Buffer | string | number | bigint | null | undefined | Reply[] | RedisError;

/** What the server answers when it refuses a command (`ERR unknown command`, `WRONGTYPE …`). */
export class RedisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisError';
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** A value as text when it is valid UTF-8, with `binary` set when it is not (then it is shown as bytes). */
export function describeBuffer(value: Buffer): { text: string; binary: boolean } {
  try {
    const text = decoder.decode(value);
    // control characters other than the usual white space make a value binary too: it would not read as text
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return { text: toHex(value), binary: true };
    return { text, binary: false };
  } catch {
    return { text: toHex(value), binary: true };
  }
}

/** Bytes as `\x00\xff…` (what redis-cli prints for a value that is not text). */
export const toHex = (value: Buffer): string => [...value].map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('');

/** Bytes as a hex dump: sixteen to a line with the offset and the printable characters. */
export function hexDump(value: Buffer): string {
  const lines: string[] = [];
  for (let i = 0; i < value.length; i += 16) {
    const chunk = value.subarray(i, i + 16);
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
    const ascii = [...chunk].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${i.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }
  return lines.join('\n');
}

/** A string as redis-cli quotes it: in double quotes, with \n \t \" \\ and \xHH for what is not printable. Text that is not ASCII is kept as text. */
export function quote(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 32 || code === 127) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function bulk(value: Buffer): string {
  const d = describeBuffer(value);
  return d.binary ? `"${d.text}"` : quote(d.text);
}

/** A reply as text, the way redis-cli prints it. */
export function formatReply(reply: Reply, indent = 0): string {
  if (reply === null || reply === undefined) return '(nil)';
  if (reply instanceof RedisError) return tr('(error) {0}', reply.message);
  if (typeof reply === 'number' || typeof reply === 'bigint') return `(integer) ${reply}`;
  if (typeof reply === 'string') return reply === 'OK' || /^[A-Z]+$/.test(reply) ? reply : quote(reply);
  if (Buffer.isBuffer(reply)) return bulk(reply);
  if (reply.length === 0) return '(empty array)';
  const width = String(reply.length).length;
  const pad = ' '.repeat(indent);
  return reply
    .map((item, i) => {
      const label = `${String(i + 1).padStart(width)}) `;
      const inner = formatReply(item, indent + label.length);
      // a nested array starts on the line of its number, its other lines are lined up under it
      return `${i === 0 ? '' : pad}${label}${inner}`;
    })
    .join('\n');
}

/** A reply as JSON-like data (buffers as text or `{ "$hex": … }`), for copying. */
export function replyToData(reply: Reply): unknown {
  if (reply === null || reply === undefined) return null;
  if (reply instanceof RedisError) return { error: reply.message };
  if (typeof reply === 'bigint') return reply.toString();
  if (typeof reply === 'number' || typeof reply === 'string') return reply;
  if (Buffer.isBuffer(reply)) {
    const d = describeBuffer(reply);
    return d.binary ? { $hex: reply.toString('hex') } : d.text;
  }
  return reply.map(replyToData);
}

// ---- time to live ----

/** A time to live as words: `no expiry`, `45 s`, `2 h 5 min`, `3 d 4 h`. -1 is a key that does not expire and -2 a key that is not there. */
export function formatTtl(ms: number): string {
  if (ms === -2) return 'no such key';
  if (ms < 0) return 'no expiry';
  const s = Math.floor(ms / 1000);
  if (s < 1) return `${ms} ms`;
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  const d = Math.floor(h / 24);
  return `${d} d${h % 24 ? ` ${h % 24} h` : ''}`;
}

/** What the person typed for a time to live (`90`, `90s`, `5m`, `2h`, `3d`) as milliseconds, or undefined when it is not one. */
export function parseTtl(text: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|d)?\s*$/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 's' || unit === 'sec' ? 1000 : unit === 'm' || unit === 'min' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const ms = Math.round(n * factor);
  return ms >= 1 ? ms : undefined;
}

/** A size in bytes in words. */
export const formatBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KB` : n < 1_073_741_824 ? `${(n / 1_048_576).toFixed(1)} MB` : `${(n / 1_073_741_824).toFixed(2)} GB`);
