import { tr } from '../shared/translate.ts';
// Colour arithmetic for the themes: hex in, hex out, nothing else. A value that is not a hex colour never gets past `parseHex`,
// so whatever a theme file says, what reaches a page's stylesheet is made of digits and letters a-f only.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function parseHex(text: string): Rgba | undefined {
  if (!HEX.test(text)) return undefined;
  let digits = text.slice(1);
  if (digits.length <= 4) digits = [...digits].map((d) => d + d).join('');
  const byte = (at: number): number => parseInt(digits.slice(at, at + 2), 16);
  return { r: byte(0), g: byte(2), b: byte(4), a: digits.length === 8 ? byte(6) / 255 : 1 };
}

const hex2 = (n: number): string => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');

export function toHex({ r, g, b, a }: Rgba): string {
  return `#${hex2(r)}${hex2(g)}${hex2(b)}${a < 1 ? hex2(a * 255) : ''}`;
}

/** `amount` of `b` over `a` (0 = a, 1 = b), in sRGB like CSS `color-mix(in srgb, …)`; the result is opaque. */
export function mix(a: string, b: string, amount: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  if (!x || !y) throw new Error(tr('mix needs two hex colours, got {0} and {1}', a, b));
  const k = Math.min(1, Math.max(0, amount));
  return toHex({ r: x.r + (y.r - x.r) * k, g: x.g + (y.g - x.g) * k, b: x.b + (y.b - x.b) * k, a: 1 });
}

/** The same colour with an alpha channel (0 to 1). */
export function withAlpha(color: string, alpha: number): string {
  const c = parseHex(color);
  if (!c) throw new Error(tr('withAlpha needs a hex colour, got {0}', color));
  return toHex({ ...c, a: Math.min(1, Math.max(0, alpha)) });
}

const channel = (v: number): number => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an opaque colour. */
export function luminance(color: string): number {
  const c = parseHex(color);
  if (!c) throw new Error(tr('luminance needs a hex colour, got {0}', color));
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const worst = (fg: string, backgrounds: readonly string[]): number => Math.min(...backgrounds.map((bg) => contrast(fg, bg)));

/** The nearest colour to `fg`, on the way to `toward`, that reads on every one of the backgrounds; `fg` itself when it already does. */
export function ensureContrast(fg: string, backgrounds: readonly string[], min: number, toward: string): string {
  if (worst(fg, backgrounds) >= min) return fg;
  for (let step = 1; step <= 40; step++) {
    const candidate = mix(fg, toward, step / 40);
    if (worst(candidate, backgrounds) >= min) return candidate;
  }
  return toward;
}
