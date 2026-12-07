// Binary cells arrive as hexadecimal text (`0x3C61…`, or `\x3C61…` from PostgreSQL). Many of them hold text (XML, JSON, plain
// strings stored as varbinary): this reads those as text, guessing the encoding, and leaves everything else as hex.

export type Encoding = 'UTF-8' | 'UTF-16LE' | 'UTF-16BE' | 'Windows-1252';

export interface Decoded {
  text: string;
  encoding: Encoding;
  /** Bytes the value has (of the part that was read, when the cell was cut). */
  bytes: number;
}

/** What the guess looks at of a long value: text shows itself in its first bytes. */
const SNIFF_BYTES = 128;

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/** The bytes behind a hex value (`0x…` or `\x…`); a last half byte (a cut value) is dropped. Anything else is not binary. */
export function hexBytes(raw: string): Uint8Array | undefined {
  const prefix = raw.charCodeAt(0) === 48 ? raw.charCodeAt(1) === 120 || raw.charCodeAt(1) === 88 : raw.charCodeAt(0) === 92 && raw.charCodeAt(1) === 120;
  if (!prefix) return undefined;
  const count = (raw.length - 2) >> 1;
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const high = hexDigit(raw.charCodeAt(2 + 2 * i));
    const low = hexDigit(raw.charCodeAt(3 + 2 * i));
    if (high < 0 || low < 0) return undefined;
    bytes[i] = high * 16 + low;
  }
  return bytes;
}

/**
 * `stream` lets a value cut in the middle of a character (the grid reads only the start of long ones) count as whole. A streaming
 * decoder remembers the bytes it was left waiting for, so each call gets its own.
 */
function decode(label: string, bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return undefined;
  }
}

/** Letters, digits, punctuation and white space; no control characters, no replacement characters. */
function readable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 ? code !== 9 && code !== 10 && code !== 13 : (code >= 0x7f && code <= 0x9f) || code === 0xfffd || code === 0xfffe || code === 0xffff) return false;
  }
  return true;
}

/** ASCII text in UTF-16 has a zero in every other byte: which ones says the byte order. */
function sniffUtf16(bytes: Uint8Array): 'UTF-16LE' | 'UTF-16BE' | undefined {
  const length = Math.min(bytes.length, SNIFF_BYTES) & ~1;
  if (length < 4) return undefined;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < length; i += 2) {
    if (bytes[i] === 0) evenZeros++;
    if (bytes[i + 1] === 0) oddZeros++;
  }
  const units = length / 2;
  if (oddZeros >= units * 0.9 && evenZeros <= units * 0.1) return 'UTF-16LE';
  if (evenZeros >= units * 0.9 && oddZeros <= units * 0.1) return 'UTF-16BE';
  return undefined;
}

/** Text in a single-byte code page (a varchar cast to varbinary): at least 70 % ASCII, no control bytes, any other byte a letter of Latin-1. */
function looksLikeLatin(bytes: Uint8Array): boolean {
  let high = 0;
  for (const byte of bytes) {
    if (byte < 32 ? byte !== 9 && byte !== 10 && byte !== 13 : byte >= 0x7f && byte < 0xa0) return false;
    if (byte >= 0x80) high++;
  }
  return high <= bytes.length * 0.3;
}

function trimZeros(bytes: Uint8Array, unit: 1 | 2): Uint8Array {
  let end = bytes.length;
  while (end >= unit && bytes[end - 1] === 0 && (unit === 1 || bytes[end - 2] === 0)) end -= unit;
  return end === bytes.length ? bytes : bytes.subarray(0, end);
}

/** Two or three bytes that happen to be valid UTF-8 (0xDEAD is a letter) are far more often a number than a word: only ASCII is trusted there. */
const SHORT = 4;
const ASCII_TEXT = /^[\x20-\x7e\t\r\n]*$/;

/** The text in these bytes, if they hold text: a byte order mark says the encoding, else UTF-16 and UTF-8 are tried, then Latin-1. */
export function decodeBytes(bytes: Uint8Array): Decoded | undefined {
  let encoding: Encoding | undefined;
  let from = 0;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'UTF-16LE';
    from = 2;
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'UTF-16BE';
    from = 2;
  } else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = 'UTF-8';
    from = 3;
  } else {
    // binary(n) pads with zeros, which would hide the pattern: look at the bytes up to the last one that is not zero (and its pair)
    let used = bytes.length;
    while (used > 0 && bytes[used - 1] === 0) used--;
    encoding = sniffUtf16(bytes.subarray(0, used + (used % 2)));
  }
  const body = bytes.subarray(from);
  const unit = encoding === 'UTF-16LE' || encoding === 'UTF-16BE' ? 2 : 1;
  const content = trimZeros(body, unit); // binary(n) pads with zeros
  if (content.length === 0) return undefined;
  if (encoding) {
    const text = decode(encoding, content);
    return text !== undefined && readable(text) ? { text, encoding, bytes: bytes.length } : undefined;
  }
  const utf8 = decode('utf-8', content);
  if (utf8 !== undefined) return readable(utf8) && (content.length >= SHORT || ASCII_TEXT.test(utf8)) ? { text: utf8, encoding: 'UTF-8', bytes: bytes.length } : undefined;
  if (!looksLikeLatin(content)) return undefined;
  const latin = decode('windows-1252', content);
  return latin !== undefined && readable(latin) ? { text: latin, encoding: 'Windows-1252', bytes: bytes.length } : undefined;
}

/** The text of a hex cell, or undefined when it is not hex or not text. */
export function decodeBinary(raw: string): Decoded | undefined {
  const bytes = hexBytes(raw);
  return bytes ? decodeBytes(bytes) : undefined;
}

/** How many bytes a hex cell has. */
export const byteCount = (raw: string): number => Math.max(0, (raw.length - 2) >> 1);
