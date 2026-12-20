import * as vscode from 'vscode';
import { colorThemeName } from '../core/settings.ts';
import type { ThemeService } from './service.ts';

interface ThemeItem extends vscode.QuickPickItem {
  id: string;
}

const modesText = (modes: readonly string[]): string => (modes.length === 2 ? vscode.l10n.t('dark and light') : vscode.l10n.t('{0} only', modes[0]));

/** Like the editor's own theme picker: the theme under the cursor is shown as it moves, and Esc puts back the one that was on. */
async function selectTheme(themes: ThemeService): Promise<void> {
  const current = colorThemeName();
  const entries = await themes.list();
  const items: (ThemeItem | vscode.QuickPickItem)[] = [
    { id: 'default', label: vscode.l10n.t('Editor colors'), description: current === 'default' ? vscode.l10n.t('current') : undefined, detail: vscode.l10n.t('No theme: DBX uses the colors of the editor theme') } as ThemeItem,
    { label: vscode.l10n.t('Themes'), kind: vscode.QuickPickItemKind.Separator },
    ...entries.filter((e) => !e.custom).map((e): ThemeItem => ({ id: e.id, label: e.name, description: e.id === current ? `${vscode.l10n.t('current')} · ${modesText(e.modes)}` : modesText(e.modes) })),
  ];
  const custom = entries.filter((e) => e.custom);
  if (custom.length > 0) {
    items.push({ label: vscode.l10n.t('Your themes'), kind: vscode.QuickPickItemKind.Separator });
    items.push(...custom.map((e): ThemeItem => ({ id: e.id, label: e.name, description: e.id === current ? `${vscode.l10n.t('current')} · ${modesText(e.modes)}` : modesText(e.modes) })));
  }
  const pick = vscode.window.createQuickPick<ThemeItem | vscode.QuickPickItem>();
  pick.title = vscode.l10n.t('DBX color theme');
  pick.placeholder = vscode.l10n.t('Pick a theme (the page and tree icons show it as you move)');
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

export function registerThemeCommands(themes: ThemeService): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('dbx.theme.select', () => selectTheme(themes)),
    vscode.commands.registerCommand('dbx.theme.openFolder', () => themes.openCustomFolder()),
  ];
}
