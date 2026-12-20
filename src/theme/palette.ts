import { tr } from '../shared/translate.ts';
// Colour themes for DBX's own pages (the table viewer, the results and the table designer) and for the icons of its tree.
//
// A theme is a short list of roles (text, background, primary, error…) given as hex colours, with a dark and a light value
// each. This file reads a theme file, picks the variant for a mode, fills in what the file leaves out, makes sure the text
// can be read, and says which of the `--vscode-*` variables the pages use each role stands for. The pages' stylesheets
// already take every colour from those variables, so a theme is applied by overriding them on the page's body.
import { contrast, ensureContrast, mix, parseHex, toHex, withAlpha } from './color.ts';

export type Mode = 'dark' | 'light';

export const TOKENS = [
  'primary',
  'secondary',
  'accent',
  'error',
  'warning',
  'success',
  'info',
  'text',
  'textMuted',
  'background',
  'backgroundPanel',
  'backgroundElement',
  'border',
  'borderActive',
  'borderSubtle',
  'diffAddedBg',
  'diffRemovedBg',
] as const;

export type Token = (typeof TOKENS)[number];

/** What a theme cannot do without; every other role has a default made from these. */
export const REQUIRED: readonly Token[] = ['background', 'text', 'primary'];

/** A colour: a hex string, the name of an entry of `defs`, or a pair of them, one for each mode. */
export type ColorValue = string | { dark?: string; light?: string };

export interface ThemeFile {
  name?: string;
  defs: Record<string, ColorValue>;
  theme: Partial<Record<Token, ColorValue>>;
}

export interface Palette {
  mode: Mode;
  primary: string;
  secondary: string;
  accent: string;
  error: string;
  warning: string;
  success: string;
  info: string;
  text: string;
  textMuted: string;
  background: string;
  backgroundPanel: string;
  backgroundElement: string;
  border: string;
  borderActive: string;
  borderSubtle: string;
  diffAddedBg: string;
  diffRemovedBg: string;
  /** Roles that follow from the others. */
  selection: string;
  hover: string;
  onPrimary: string;
  onAccent: string;
}

const MAX_REFERENCE_DEPTH = 8;
const TEXT_CONTRAST = 4.5;
const ICON_CONTRAST = 3;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isToken = (key: string): key is Token => (TOKENS as readonly string[]).includes(key);

function readValue(raw: unknown, where: string, problems: string[]): ColorValue | undefined {
  if (typeof raw === 'string') return raw;
  if (isRecord(raw)) {
    const out: { dark?: string; light?: string } = {};
    for (const [key, value] of Object.entries(raw)) {
      if ((key === 'dark' || key === 'light') && typeof value === 'string') out[key] = value;
      else problems.push(tr('{0}.{1}: only "dark" and "light" colours are read', where, key));
    }
    if (out.dark !== undefined || out.light !== undefined) return out;
  }
  problems.push(tr('{0}: expected a colour or { "dark": …, "light": … }', where));
  return undefined;
}

/** Reads the JSON of a theme file. `file` is missing when something the theme cannot do without is wrong; `problems` says what was skipped. */
export function parseThemeFile(data: unknown): { file?: ThemeFile; problems: string[] } {
  const problems: string[] = [];
  if (!isRecord(data) || !isRecord(data.theme)) return { problems: [tr('expected an object with a "theme" object')] };
  const file: ThemeFile = { defs: {}, theme: {} };
  if (typeof data.name === 'string' && data.name.trim() !== '') file.name = data.name.trim().slice(0, 60);
  if (data.defs !== undefined) {
    if (!isRecord(data.defs)) problems.push(tr('defs: expected an object'));
    else {
      for (const [key, raw] of Object.entries(data.defs)) {
        const value = readValue(raw, `defs.${key}`, problems);
        if (value !== undefined) file.defs[key] = value;
      }
    }
  }
  for (const [key, raw] of Object.entries(data.theme)) {
    if (!isToken(key)) {
      problems.push(tr('theme.{0}: not a colour DBX uses (ignored)', key));
      continue;
    }
    const value = readValue(raw, `theme.${key}`, problems);
    if (value !== undefined) file.theme[key] = value;
  }
  const missing = REQUIRED.filter((token) => file.theme[token] === undefined);
  if (missing.length > 0) return { problems: [...problems, tr('theme: {0} {1} required', missing.join(', '), missing.length === 1 ? tr('is') : tr('are'))] };
  return { file, problems };
}

const other = (mode: Mode): Mode => (mode === 'dark' ? 'light' : 'dark');

/** The colour for a mode; a theme with one mode only gives that one to both. */
function pick(value: ColorValue, mode: Mode): string | undefined {
  return typeof value === 'string' ? value : (value[mode] ?? value[other(mode)]);
}

function lookup(raw: string, mode: Mode, defs: Record<string, ColorValue>, depth = 0): string | undefined {
  const direct = parseHex(raw);
  // Translucent colours are refused: the contrast of one depends on what is behind it.
  if (direct) return direct.a === 1 ? toHex(direct) : undefined;
  if (depth >= MAX_REFERENCE_DEPTH || !Object.hasOwn(defs, raw)) return undefined;
  const value = pick(defs[raw]!, mode);
  return value === undefined ? undefined : lookup(value, mode, defs, depth + 1);
}

/** The modes a theme has colours for. */
export function modesOf(file: ThemeFile): Mode[] {
  const has = (mode: Mode): boolean => Object.values(file.theme).some((value) => typeof value === 'object' && value[mode] !== undefined);
  const strings = Object.values(file.theme).some((value) => typeof value === 'string');
  const modes: Mode[] = (['dark', 'light'] as const).filter((mode) => strings || has(mode));
  return modes.length > 0 ? modes : ['dark'];
}

const DEFAULTS: Record<Mode, Record<'error' | 'warning' | 'success', string>> = {
  dark: { error: '#f87171', warning: '#fbbf24', success: '#4ade80' },
  light: { error: '#b91c1c', warning: '#a16207', success: '#15803d' },
};

/** Picks the variant for `mode`, fills in the roles the file leaves out, and moves any colour that would be unreadable. `notes` says what was changed or wrong. */
export function resolveTheme(file: ThemeFile, requested: Mode): { palette: Palette; notes: string[] } {
  // A theme with one mode gives it to both, and then the palette is that mode (the stylesheet says which it is).
  const mode = modesOf(file).includes(requested) ? requested : other(requested);
  const notes: string[] = [];
  const given: Partial<Record<Token, string>> = {};
  for (const token of TOKENS) {
    const value = file.theme[token];
    if (value === undefined) continue;
    const raw = pick(value, mode);
    const color = raw === undefined ? undefined : lookup(raw, mode, file.defs);
    if (color === undefined) notes.push(tr('{0}: "{1}" is not a colour or a name in defs (ignored)', token, raw ?? ''));
    else given[token] = color;
  }
  const missing = REQUIRED.filter((token) => given[token] === undefined);
  if (missing.length > 0) throw new Error(tr('The theme has no usable {0} for {1}', missing.join(', '), mode));

  const background = given.background!;
  const extreme = mode === 'dark' ? '#ffffff' : '#000000';
  const text = given.text!;
  const backgroundPanel = given.backgroundPanel ?? mix(background, text, 0.04);
  const backgroundElement = given.backgroundElement ?? mix(background, text, 0.09);
  // Text is read on every surface; a colour that stands for a state or a link, on the two a page is made of; the two that only
  // tint icons and badges need to be seen, not read.
  const onAll = [background, backgroundPanel, backgroundElement];
  const onPage = [background, backgroundPanel];
  const readable = (token: Token, color: string, toward: string, surfaces: readonly string[], min: number): string => {
    const fixed = ensureContrast(color, surfaces, min, toward);
    if (fixed !== color) notes.push(`${token}: ${color} is under ${min}:1 on the background, moved to ${fixed}`);
    return fixed;
  };
  const readableText = readable('text', text, extreme, onAll, TEXT_CONTRAST);
  const primary = readable('primary', given.primary!, extreme, onPage, TEXT_CONTRAST);
  const colored = (token: 'info' | 'error' | 'warning' | 'success', fallback: string): string => readable(token, given[token] ?? fallback, extreme, onPage, TEXT_CONTRAST);
  const tint = (token: 'secondary' | 'accent'): string => readable(token, given[token] ?? primary, extreme, [background], ICON_CONTRAST);
  const defaults = DEFAULTS[mode];
  const accent = tint('accent');
  const secondary = tint('secondary');
  const textMuted = readable('textMuted', given.textMuted ?? mix(readableText, background, 0.32), readableText, onAll, TEXT_CONTRAST);
  const error = colored('error', defaults.error);
  const warning = colored('warning', defaults.warning);
  const success = colored('success', defaults.success);

  // What is drawn over a selected row has to be readable too, so the tint is lightened until it is.
  const tinted = (color: string, from: number): string => {
    let tint = mix(background, color, from);
    for (let amount = from; amount > 0.04 && contrast(readableText, tint) < TEXT_CONTRAST; amount -= 0.05) tint = mix(background, color, amount);
    return tint;
  };
  const selection = tinted(primary, 0.3);
  const onColor = (color: string): string => [background, readableText, '#ffffff', '#000000'].find((candidate) => contrast(candidate, color) >= TEXT_CONTRAST) ?? '#000000';

  return {
    notes,
    palette: {
      mode,
      primary,
      secondary,
      accent,
      error,
      warning,
      success,
      info: colored('info', primary),
      text: readableText,
      textMuted,
      background,
      backgroundPanel,
      backgroundElement,
      border: given.border ?? mix(background, readableText, 0.2),
      borderActive: given.borderActive ?? primary,
      borderSubtle: given.borderSubtle ?? mix(background, readableText, 0.11),
      diffAddedBg: given.diffAddedBg ?? tinted(success, 0.2),
      diffRemovedBg: given.diffRemovedBg ?? tinted(error, 0.2),
      selection,
      hover: mix(background, readableText, 0.07),
      onPrimary: onColor(primary),
      onAccent: onColor(accent),
    },
  };
}

/** The `--vscode-*` variables the pages read, as this palette says. Everything else (fonts, sizes) stays the editor's. */
export function paletteVars(p: Palette): [string, string][] {
  const shadow = withAlpha('#000000', p.mode === 'dark' ? 0.45 : 0.2);
  const slider = (alpha: number): string => withAlpha(p.text, alpha);
  const inactiveSelection = mix(p.background, p.primary, 0.2);
  return [
    ['foreground', p.text],
    ['descriptionForeground', p.textMuted],
    ['errorForeground', p.error],
    ['focusBorder', p.borderActive],
    ['editor-background', p.background],
    ['editor-foreground', p.text],
    ['editorWidget-background', p.backgroundPanel],
    ['editorGutter-background', p.background],
    ['editorGutter-modifiedBackground', p.info],
    ['editorGutter-addedBackground', p.success],
    ['editorLineNumber-activeForeground', p.text],
    ['editorWarning-foreground', p.warning],
    ['panel-border', p.border],
    ['widget-border', p.border],
    ['widget-shadow', shadow],
    ['contrastBorder', p.border],
    ['sash-hoverBorder', p.borderActive],
    ['list-hoverBackground', p.hover],
    ['list-activeSelectionBackground', p.selection],
    ['list-activeSelectionForeground', p.text],
    ['list-inactiveSelectionBackground', inactiveSelection],
    ['list-inactiveSelectionForeground', p.text],
    ['input-background', p.backgroundElement],
    ['input-foreground', p.text],
    ['input-border', p.border],
    ['input-placeholderForeground', p.textMuted],
    ['inputValidation-errorBorder', p.error],
    ['inputValidation-warningBorder', p.warning],
    ['sideBar-background', p.backgroundPanel],
    ['inputValidation-errorBackground', mix(p.background, p.error, 0.18)],
    ['inputValidation-warningBackground', mix(p.background, p.warning, 0.18)],
    ['button-background', p.primary],
    ['button-foreground', p.onPrimary],
    ['button-hoverBackground', mix(p.primary, p.mode === 'dark' ? '#ffffff' : '#000000', 0.12)],
    ['button-secondaryBackground', p.backgroundElement],
    ['button-secondaryBorder', p.border],
    ['button-secondaryForeground', p.text],
    ['button-secondaryHoverBackground', p.hover],
    ['toolbar-hoverBackground', mix(p.background, p.text, 0.1)],
    ['toolbar-activeBackground', mix(p.background, p.text, 0.16)],
    ['badge-background', p.accent],
    ['badge-foreground', p.onAccent],
    ['textLink-foreground', p.primary],
    ['textBlockQuote-background', p.backgroundPanel],
    ['textBlockQuote-border', p.accent],
    ['panelTitle-activeForeground', p.text],
    ['panelTitle-inactiveForeground', p.textMuted],
    ['panelTitle-activeBorder', p.primary],
    ['menu-background', p.backgroundPanel],
    ['menu-foreground', p.text],
    ['menu-border', p.border],
    ['menu-separatorBackground', p.borderSubtle],
    ['menu-selectionBackground', p.selection],
    ['menu-selectionForeground', p.text],
    ['testing-iconPassed', p.success],
    ['charts-green', p.success],
    ['charts-blue', p.info],
    // the rest of the colours a chart tells its series apart by: the theme's own roles, so a chart is in the theme's colours too
    ['charts-red', p.error],
    ['charts-orange', p.warning],
    ['charts-purple', p.secondary],
    ['charts-yellow', p.accent],
    ['gitDecoration-addedResourceForeground', p.success],
    ['gitDecoration-modifiedResourceForeground', p.warning],
    ['diffEditor-insertedLineBackground', p.diffAddedBg],
    ['diffEditor-removedLineBackground', p.diffRemovedBg],
    ['scrollbarSlider-background', slider(0.2)],
    ['scrollbarSlider-hoverBackground', slider(0.32)],
    ['scrollbarSlider-activeBackground', slider(0.44)],
  ];
}

/** The stylesheet a page gets: the variables on its body (VS Code writes its own on the root, so these win there and only there). */
export function paletteCss(p: Palette): string {
  const lines = paletteVars(p).map(([name, value]) => `--vscode-${name}:${value};`);
  return `:root{color-scheme:${p.mode}}\nbody{${lines.join('')}}`;
}
