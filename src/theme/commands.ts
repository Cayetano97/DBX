import * as vscode from 'vscode';
import { colorThemeMode, colorThemeName } from '../core/settings.ts';
import type { ThemeService } from './service.ts';
import { showPick } from '../ui/messages.ts';

interface ThemeItem extends vscode.QuickPickItem {
  id: string;
}

const modesText = (modes: readonly string[]): string => (modes.length === 2 ? 'dark and light' : `${modes[0]} only`);

/** Like the editor's own theme picker: the theme under the cursor is shown as it moves, and Esc puts back the one that was on. */
async function selectTheme(themes: ThemeService): Promise<void> {
  const current = colorThemeName();
  const entries = await themes.list();
  const items: (ThemeItem | vscode.QuickPickItem)[] = [
    { id: 'default', label: 'Editor colors', description: current === 'default' ? 'current' : undefined, detail: 'No theme: DBX uses the colors of the editor theme' } as ThemeItem,
    { label: 'Themes', kind: vscode.QuickPickItemKind.Separator },
    ...entries.filter((e) => !e.custom).map((e): ThemeItem => ({ id: e.id, label: e.name, description: e.id === current ? `current · ${modesText(e.modes)}` : modesText(e.modes) })),
  ];
  const custom = entries.filter((e) => e.custom);
  if (custom.length > 0) {
    items.push({ label: 'Your themes', kind: vscode.QuickPickItemKind.Separator });
    items.push(...custom.map((e): ThemeItem => ({ id: e.id, label: e.name, description: e.id === current ? `current · ${modesText(e.modes)}` : modesText(e.modes) })));
  }
  const pick = vscode.window.createQuickPick<ThemeItem | vscode.QuickPickItem>();
  pick.title = 'DBX color theme';
  pick.placeholder = 'Pick a theme (the page and tree icons show it as you move)';
  pick.items = items;
  pick.activeItems = pick.items.filter((i) => (i as ThemeItem).id === current);
  const chosen = await new Promise<ThemeItem | undefined>((resolve) => {
    pick.onDidChangeActive((active) => {
      const first = active[0] as ThemeItem | undefined;
      if (first?.id) themes.preview(first.id);
    });
    pick.onDidAccept(() => resolve(pick.selectedItems[0] as ThemeItem | undefined));
    pick.onDidHide(() => resolve(undefined));
    pick.show();
  });
  pick.dispose();
  if (chosen?.id) await themes.setTheme(chosen.id);
  themes.preview(undefined);
}

async function selectMode(themes: ThemeService): Promise<void> {
  const current = colorThemeMode();
  const modes = [
    { id: 'system', label: 'System', detail: 'Dark when the editor theme is dark, light when it is light' },
    { id: 'dark', label: 'Dark', detail: 'Always the theme’s dark colors' },
    { id: 'light', label: 'Light', detail: 'Always the theme’s light colors' },
  ] as const;
  const choice = await showPick(
    modes.map((m) => ({ ...m, description: m.id === current ? 'current' : undefined })),
    { title: 'DBX color theme mode', placeHolder: 'Which colors of the theme to use' },
  );
  if (choice) await themes.setMode(choice.id);
}

export function registerThemeCommands(themes: ThemeService): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('dbx.theme.select', () => selectTheme(themes)),
    vscode.commands.registerCommand('dbx.theme.mode', () => selectMode(themes)),
    vscode.commands.registerCommand('dbx.theme.openFolder', () => themes.openCustomFolder()),
  ];
}
