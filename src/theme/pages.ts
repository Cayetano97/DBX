import type * as vscode from 'vscode';

/** What a page's host needs of the colour themes: the page is made by `render` and kept in the theme's colours for as long as it lives. */
export interface PageThemes {
  bindPanel(panel: vscode.WebviewPanel, render: (themeCss: string) => string): void;
  bindView(view: vscode.WebviewView, render: (themeCss: string) => string): void;
}

/** For tests and hosts that have no themes: the page is made once, in the editor's own colours. */
export const NO_THEMES: PageThemes = {
  bindPanel: (panel, render) => void (panel.webview.html = render('')),
  bindView: (view, render) => void (view.webview.html = render('')),
};
