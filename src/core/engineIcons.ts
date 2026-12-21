import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProfileColor } from './profiles.ts';
import type { EngineKind } from '../worker/protocol.ts';

/**
 * The engine logos (media/engines/<key>.svg), drawn as data URIs. A logo always shows in its
 * own colours (PostgreSQL blue even on a production profile) — repinting it with the profile
 * colour hid which engine it was. The profile colour rides along as a small badge in the
 * corner instead, so production in red still reads as production. Disconnected connections
 * show the logo desaturated towards grey (the way SQLTools' inactive icons do), so the
 * engine stays recognisable by hue. Sources and licenses: media/engines/NOTICES.md.
 */
export type EngineIconKey = EngineKind | 'redis' | 'mongodb';
export type EngineIconState = 'connected' | 'disconnected' | 'brand';

export const ENGINE_BRAND_COLOR: Record<EngineIconKey, string> = {
  pg: '#336791',
  mssql: '#EE352C',
  mysql: '#00618A',
  sqlite: '#003B57',
  oracle: '#EA1B22',
  redis: '#FF4438',
  mongodb: '#47A248',
};

// The hexes the settings page paints profile colours with (src/webview/settings/main.ts), so a
// connection wears the same red in the tree as on its card. A ThemeIcon could take the editor's
// own `charts.*` colour instead; an SVG fill cannot, so this is the honest approximation.
const PROFILE_COLOR_HEX: Record<ProfileColor, string> = {
  red: '#e5484d', orange: '#f76b15', yellow: '#ffd60a', green: '#30a46c', blue: '#0090ff', purple: '#8e4ec6',
};

const DISCONNECTED_FILL = '#8A8D93';

let extensionPath = '';
let listening = false;
const svgCache = new Map<EngineIconKey, string>();
const uriCache = new Map<string, vscode.Uri>();

/** Points the module at the extension folder (media/engines) and forgets cached fills when the editor theme flips light/dark. */
export function initEngineIcons(root: string): void {
  extensionPath = root;
  if (listening) return;
  listening = true;
  vscode.window.onDidChangeActiveColorTheme(() => uriCache.clear());
}

const svgOf = (key: EngineIconKey): string | undefined => {
  if (!extensionPath) return undefined;
  const cached = svgCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const text = readFileSync(path.join(extensionPath, 'media', 'engines', `${key}.svg`), 'utf8');
    svgCache.set(key, text);
    return text;
  } catch {
    return undefined;
  }
};

const isLightTheme = (): boolean => {
  const { kind } = vscode.window.activeColorTheme;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
};

/** Raises a colour's lightness until it reads on a dark background (SQLite's navy nearly vanishes there). */
const lightenOnDark = (hex: string): string => {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;
  if (lightness >= 0.55) return hex;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = 60 * (((g - b) / delta) % 6);
    else if (max === g) hue = 60 * ((b - r) / delta + 2);
    else hue = 60 * ((r - g) / delta + 4);
  }
  if (hue < 0) hue += 360;
  const target = 0.58;
  const c = (1 - Math.abs(2 * target - 1)) * saturation;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = target - c / 2;
  const sector = Math.floor(hue / 60) % 6;
  const [rr, gg, bb] = [
    [c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x],
  ][sector] as [number, number, number];
  const channel = (v: number): string => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${channel(rr)}${channel(gg)}${channel(bb)}`;
};

/** Mixes two hex colours (t = weight of the first). */
const mixHex = (a: string, b: string, t: number): string => {
  const channel = (hex: string, i: number): number => parseInt(hex.slice(i, i + 2), 16);
  const mixed = [1, 3, 5].map((i) => Math.round(channel(a, i) * t + channel(b, i) * (1 - t)).toString(16).padStart(2, '0'));
  return `#${mixed.join('')}`;
};

const fillOf = (key: EngineIconKey, state: EngineIconState): string => {
  const brand = ENGINE_BRAND_COLOR[key];
  if (state === 'disconnected') return mixHex(brand, DISCONNECTED_FILL, 0.45);
  return isLightTheme() ? brand : lightenOnDark(brand);
};

/** The profile colour as a small badge in the logo's corner (the Settings cards draw the same badge in CSS). */
const badgeFor = (svg: string, color: string): string => {
  const hex = PROFILE_COLOR_HEX[color as ProfileColor];
  if (!hex) return svg;
  const match = svg.match(/viewBox="(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)"/);
  if (!match) return svg;
  const [x, y, w, h] = match.slice(1).map(Number);
  const r = w * 0.11;
  const num = (n: number): string => String(Math.round(n * 10) / 10);
  const circle = `<circle cx="${num(x + w - r * 1.05)}" cy="${num(y + h - r * 1.05)}" r="${num(r)}" fill="${hex}"/>`;
  return svg.replace('</svg>', `${circle}</svg>`);
};

const filledSvg = (key: EngineIconKey, state: EngineIconState, color?: string): string | undefined => {
  const svg = svgOf(key);
  if (svg === undefined) return undefined;
  // PostgreSQL's file carries its own two colours (no currentColor to substitute): disconnected desaturates them the same way.
  const filled =
    key === 'pg' && state === 'disconnected'
      ? svg.replaceAll('#336791', mixHex('#336791', DISCONNECTED_FILL, 0.45)).replaceAll('#FFFFFF', '#C6C6C6')
      : svg.replaceAll('currentColor', fillOf(key, state));
  return color ? badgeFor(filled, color) : filled;
};

/** The engine's logo as a data URI, filled for this state and profile colour; `undefined` before init or without the file. */
export function engineIconUri(key: EngineIconKey, state: EngineIconState, color?: string): vscode.Uri | undefined {
  const filled = filledSvg(key, state, color);
  if (filled === undefined) return undefined;
  const cacheKey = `${key}|${state}|${color ?? ''}|${isLightTheme() ? 'l' : 'd'}`;
  const cached = uriCache.get(cacheKey);
  if (cached) return cached;
  const uri = vscode.Uri.parse(`data:image/svg+xml;utf8,${encodeURIComponent(filled)}`);
  uriCache.set(cacheKey, uri);
  return uri;
};

/** What a webview page can put in an <img src>: the same data URI, built directly (a Uri round-trip would encode the `%` again and the page would show a broken image). */
export function engineIconData(key: EngineIconKey, state: EngineIconState, color?: string): string | undefined {
  const filled = filledSvg(key, state, color);
  return filled === undefined ? undefined : `data:image/svg+xml;utf8,${encodeURIComponent(filled)}`;
};

/** The tree icon for a connection: its engine's logo, or the generic database codicon when the logo is unavailable. */
export function engineIcon(key: EngineIconKey, state: EngineIconState, color?: string): vscode.Uri | vscode.ThemeIcon {
  const uri = engineIconUri(key, state, color);
  if (uri) return uri;
  if (color && PROFILE_COLOR_HEX[color as ProfileColor]) return new vscode.ThemeIcon('database', new vscode.ThemeColor(`charts.${color}`));
  return new vscode.ThemeIcon('database', state === 'connected' ? new vscode.ThemeColor('charts.green') : undefined);
};
