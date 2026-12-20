import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { colorThemeMode, colorThemeName } from '../core/settings.ts';
import { modesOf, paletteCss, parseThemeFile, resolveTheme, type Mode, type Palette, type ThemeFile } from './palette.ts';
import type { PageThemes } from './pages.ts';

/** The tree's icons, which a theme draws in its own colours. */
export type IconName =
  | 'connection'
  | 'connected'
  | 'failed'
  | 'schema'
  | 'folder'
  | 'table'
  | 'foreign'
  | 'view'
  | 'column'
  | 'key'
  | 'routine'
  | 'procedure'
  | 'aggregate'
  | 'trigger'
  | 'pinned'
  | 'info';

// A codicon of media/icons for each, and the role whose colour it takes.
const ICONS: Record<IconName, { file: string; color: keyof Palette }> = {
  connection: { file: 'connection', color: 'textMuted' },
  connected: { file: 'connection', color: 'success' },
  failed: { file: 'error', color: 'error' },
  schema: { file: 'schema', color: 'secondary' },
  folder: { file: 'folder', color: 'textMuted' },
  table: { file: 'table', color: 'primary' },
  foreign: { file: 'foreign', color: 'textMuted' },
  view: { file: 'view', color: 'info' },
  column: { file: 'column', color: 'textMuted' },
  key: { file: 'key', color: 'warning' },
  routine: { file: 'routine', color: 'secondary' },
  procedure: { file: 'routine', color: 'accent' },
  aggregate: { file: 'aggregate', color: 'info' },
  trigger: { file: 'trigger', color: 'warning' },
  pinned: { file: 'pinned', color: 'accent' },
  info: { file: 'info', color: 'info' },
};

export interface ThemeEntry {
  id: string;
  name: string;
  custom: boolean;
  modes: Mode[];
}

interface Loaded {
  name: string;
  file: ThemeFile;
  custom: boolean;
}

/** A page that is following the theme: what it was made with, and how to make it again. */
interface Page {
  webview: vscode.Webview;
  render(themeCss: string): string;
  visible(): boolean;
  /** The stylesheet inside `webview.html`, which is what a hidden page loads again when it is shown. */
  stored: string;
}

const MAX_THEME_BYTES = 64 * 1024;
// A file's name is the theme's name, and it goes into a setting and a menu: keep it to what reads well in both.
const SAFE_NAME = /^[\w][\w .()+-]{0,59}$/;

/**
 * The colour theme of DBX's pages and tree icons. The editor's own theme stays what colours the rest of VS Code (an extension
 * cannot change that), so a theme here only changes what DBX draws itself. It steps aside, and the editor's colours are used,
 * for as long as a high contrast theme is on: those colours are the person's choice of what they can see.
 */
export class ThemeService implements PageThemes, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly context: vscode.ExtensionContext;
  private readonly log: vscode.LogOutputChannel;
  private readonly folder: vscode.Uri;
  private readonly listeners: vscode.Disposable[];
  private readonly pages = new Set<Page>();
  private readonly icons = new Map<IconName, vscode.Uri>();
  private readonly svgs = new Map<string, string>();
  private readonly warned = new Set<string>();
  private custom: Map<string, Loaded> | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private palette: Palette | undefined;
  private css = '';
  private paletteKey = 'null';
  private previewing: string | undefined;
  private previewTimer: ReturnType<typeof setTimeout> | undefined;
  private run = 0;

  constructor(context: vscode.ExtensionContext, log: vscode.LogOutputChannel) {
    this.context = context;
    this.log = log;
    this.folder = vscode.Uri.joinPath(context.globalStorageUri, 'themes');
    this.listeners = [
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbx.theme') || e.affectsConfiguration('dbx.themeMode')) void this.refresh();
      }),
      vscode.window.onDidChangeActiveColorTheme(() => void this.refresh()),
    ];
    // Nothing to read or work out for the default, which is what almost everyone has.
    if (colorThemeName() !== 'default') void this.refresh();
  }

  /** The folder a person puts their own theme files in. */
  get customFolder(): vscode.Uri {
    return this.folder;
  }

  /** The stylesheet pages get now (empty when the editor's own colours are used). */
  get themeCss(): string {
    return this.css;
  }

  /** The icon of the tree in the theme's colour; nothing when no theme is on and the editor's own icon should be used. */
  icon(name: IconName): vscode.Uri | undefined {
    const { palette } = this;
    if (!palette) return undefined;
    const cached = this.icons.get(name);
    if (cached) return cached;
    const { file, color } = ICONS[name];
    const svg = this.svg(file);
    if (svg === undefined) return undefined;
    const uri = vscode.Uri.parse(`data:image/svg+xml;utf8,${encodeURIComponent(svg.replace('currentColor', palette[color] as string))}`);
    this.icons.set(name, uri);
    return uri;
  }

  bindPanel(panel: vscode.WebviewPanel, render: (themeCss: string) => string): void {
    const page = this.add(panel.webview, render, () => panel.visible);
    const subscriptions = [panel.onDidChangeViewState(() => this.settle(page)), panel.onDidDispose(() => this.remove(page, subscriptions))];
  }

  bindView(view: vscode.WebviewView, render: (themeCss: string) => string): void {
    const page = this.add(view.webview, render, () => view.visible);
    const subscriptions = [view.onDidChangeVisibility(() => this.settle(page)), view.onDidDispose(() => this.remove(page, subscriptions))];
  }

  /** Every theme there is: the ones that come with DBX and the ones in the custom folder (which win when a name is the same). */
  async list(): Promise<ThemeEntry[]> {
    const { BUILTIN_THEMES } = await import('./builtin.ts');
    const entries = new Map<string, ThemeEntry>();
    for (const t of BUILTIN_THEMES) entries.set(t.id, { id: t.id, name: t.name, custom: false, modes: modesOf(t.file) });
    for (const [id, t] of await this.loadCustom()) entries.set(id, { id, name: t.name, custom: true, modes: modesOf(t.file) });
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  async setTheme(id: string): Promise<void> {
    // Saving ends any preview first, so the configuration change resolves to the new theme
    // directly instead of repainting the old saved one on the way.
    this.previewing = undefined;
    this.clearPreviewTimer();
    await vscode.workspace.getConfiguration('dbx').update('theme', id, vscode.ConfigurationTarget.Global);
  }

  async setMode(mode: 'system' | 'dark' | 'light'): Promise<void> {
    this.previewing = undefined;
    this.clearPreviewTimer();
    await vscode.workspace.getConfiguration('dbx').update('themeMode', mode, vscode.ConfigurationTarget.Global);
  }

  /** Shows a theme without saving it (the picker does it as the cursor moves); `undefined` goes back to the saved one. */
  preview(id: string | undefined): void {
    this.clearPreviewTimer();
    this.previewing = id;
    if (id !== undefined) {
      void this.refresh();
      return;
    }
    // Restoring the saved theme is deferred a moment: sweeping across the gallery leaves one card
    // and enters the next in the same breath, and repainting the saved theme in between flickers.
    this.previewTimer = setTimeout(() => {
      this.previewTimer = undefined;
      void this.refresh();
    }, 80);
  }

  private clearPreviewTimer(): void {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = undefined;
  }

  /** Makes the folder for custom themes, with an example in it the first time, and opens it. */
  async openCustomFolder(): Promise<void> {
    await vscode.workspace.fs.createDirectory(this.folder);
    const entries = await vscode.workspace.fs.readDirectory(this.folder);
    if (entries.length === 0) {
      const example = {
        name: 'My Theme',
        defs: { ink: '#e8e6e3', night: '#14161b', sky: '#6cb6ff', raised: '#1d2027' },
        theme: {
          background: 'night',
          backgroundPanel: { dark: '#101216', light: '#f4f4f5' },
          backgroundElement: 'raised',
          text: { dark: 'ink', light: '#1b1f24' },
          primary: { dark: 'sky', light: '#0b5cad' },
        },
      };
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(this.folder, 'my-theme.json'), new TextEncoder().encode(`${JSON.stringify(example, null, 2)}\n`));
    }
    this.watch();
    await vscode.commands.executeCommand('revealFileInOS', this.folder);
  }

  dispose(): void {
    this.clearPreviewTimer();
    this.run++;
    for (const listener of this.listeners) listener.dispose();
    this.watcher?.dispose();
    this.changed.dispose();
  }

  // ---- working out the theme ----

  private mode(): Mode {
    const setting = colorThemeMode();
    if (setting !== 'system') return setting;
    const kind = vscode.window.activeColorTheme.kind;
    return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
  }

  private async refresh(): Promise<void> {
    this.clearPreviewTimer();
    const run = ++this.run;
    const palette = await this.paletteFor(this.previewing ?? colorThemeName());
    if (run !== this.run) return;
    const css = palette ? paletteCss(palette) : '';
    // The icons use roles the stylesheet does not, so the whole palette decides whether anything changed.
    const key = JSON.stringify(palette ?? null);
    this.palette = palette;
    if (key === this.paletteKey) return;
    this.paletteKey = key;
    this.css = css;
    this.icons.clear();
    this.push();
    this.changed.fire();
  }

  private async paletteFor(id: string): Promise<Palette | undefined> {
    const kind = vscode.window.activeColorTheme.kind;
    if (id === 'default' || kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight) return undefined;
    const theme = await this.find(id);
    if (!theme) {
      if (!this.warned.has(id)) this.log.warn(`DBX color theme "${id}" was not found; the editor's colors are used. Choose one with "DBX: Select Color Theme".`);
      this.warned.add(id);
      return undefined;
    }
    const { palette, notes } = resolveTheme(theme.file, this.mode());
    const key = `${id}/${palette.mode}/${notes.join('|')}`;
    if (notes.length > 0 && !this.warned.has(key)) {
      this.warned.add(key);
      this.log.info(`DBX color theme "${theme.name}" (${palette.mode}):\n  ${notes.join('\n  ')}`);
    }
    return palette;
  }

  private async find(id: string): Promise<Loaded | undefined> {
    const custom = (await this.loadCustom()).get(id);
    if (custom) return custom;
    const { BUILTIN_BY_ID } = await import('./builtin.ts');
    const builtin = BUILTIN_BY_ID.get(id);
    return builtin && { name: builtin.name, file: builtin.file, custom: false };
  }

  private async loadCustom(): Promise<Map<string, Loaded>> {
    if (this.custom) return this.custom;
    const found = new Map<string, Loaded>();
    let names: [string, vscode.FileType][] = [];
    try {
      names = await vscode.workspace.fs.readDirectory(this.folder);
    } catch {
      // no folder yet: no custom themes
    }
    for (const [fileName, type] of names) {
      if (type !== vscode.FileType.File || !fileName.toLowerCase().endsWith('.json')) continue;
      const id = fileName.slice(0, -'.json'.length);
      if (!SAFE_NAME.test(id)) {
        this.log.warn(`DBX theme file "${fileName}" is ignored: use letters, digits, spaces, dots, dashes and brackets in its name.`);
        continue;
      }
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.folder, fileName));
        if (bytes.byteLength > MAX_THEME_BYTES) throw new Error('the file is larger than 64 KB');
        const { file, problems } = parseThemeFile(JSON.parse(new TextDecoder().decode(bytes)));
        if (problems.length > 0) this.log.warn(`DBX theme file "${fileName}":\n  ${problems.join('\n  ')}`);
        if (file) found.set(id, { name: file.name ?? id, file, custom: true });
      } catch (err) {
        this.log.warn(`DBX theme file "${fileName}" is ignored: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.custom = found;
    if (names.length > 0) this.watch();
    return found;
  }

  /** A file of the custom folder changed: it is read again, and a theme being edited shows its changes at once. */
  private watch(): void {
    if (this.watcher) return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder, '*.json'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.custom = undefined;
        this.warned.clear();
        void this.refresh();
      }, 200);
    };
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    watcher.onDidDelete(changed);
    this.watcher = watcher;
  }

  private svg(file: string): string | undefined {
    const known = this.svgs.get(file);
    if (known !== undefined) return known;
    try {
      const text = readFileSync(path.join(this.context.extensionPath, 'media', 'icons', `${file}.svg`), 'utf8');
      this.svgs.set(file, text);
      return text;
    } catch (err) {
      this.log.warn(`DBX icon ${file} could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  // ---- the pages that follow it ----

  private add(webview: vscode.Webview, render: (themeCss: string) => string, visible: () => boolean): Page {
    const page: Page = { webview, render, visible, stored: this.css };
    webview.html = render(this.css);
    this.pages.add(page);
    return page;
  }

  private remove(page: Page, subscriptions: vscode.Disposable[]): void {
    this.pages.delete(page);
    for (const subscription of subscriptions) subscription.dispose();
  }

  /** A page that is hidden is thrown away and made again from `html` when it is shown, so that is kept up to date; one on screen is told. */
  private settle(page: Page): void {
    if (page.visible() || page.stored === this.css) return;
    page.stored = this.css;
    page.webview.html = page.render(this.css);
  }

  private push(): void {
    for (const page of this.pages) {
      if (page.visible()) void page.webview.postMessage({ type: 'dbx.theme', css: this.css });
      else this.settle(page);
    }
  }
}
